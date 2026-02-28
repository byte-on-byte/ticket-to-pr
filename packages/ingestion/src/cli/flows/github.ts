import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { select, input, confirm } from "@inquirer/prompts";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { GitHubProvider } from "../../integrations/github/provider.js";
import { buildGitHubAppManifest } from "../../integrations/github/manifest.js";
import { heading, success, error, info, spinner } from "../ui.js";

export interface GitHubFlowOptions {
  /** GitHub org name — used to scope the app creation URL and app name */
  orgName?: string;
}

export interface GitHubFlowResult {
  configured: boolean;
  appId?: string;
  appSlug?: string;
}

export async function runGitHubFlow(
  provider: GitHubProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
  options: GitHubFlowOptions = {},
): Promise<GitHubFlowResult> {
  heading("GitHub");

  const method = await select<"manifest" | "manual">({
    message: "How would you like to configure GitHub?",
    choices: [
      { name: "Create new GitHub App (opens browser)", value: "manifest" },
      { name: "Enter existing credentials manually", value: "manual" },
    ],
  });

  if (method === "manifest") {
    return runManifestFlow(provider, credentialResolver, tenantId, baseUrl, options.orgName);
  }

  return runManualFlow(provider, credentialResolver, tenantId);
}

async function runManifestFlow(
  provider: GitHubProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
  orgName?: string,
): Promise<GitHubFlowResult> {
  const appName = orgName ? `ticket-to-pr-${orgName}` : undefined;
  const manifest = buildGitHubAppManifest(baseUrl, appName);

  // The manifest's redirect_url points to the public baseUrl:
  //   ${baseUrl}/api/admin/integrations/github/callback
  // GitHub redirects the browser there after app creation.
  // The Fastify handler exchanges the code, stores credentials in the DB,
  // then the CLI polls the DB for those stored credentials.

  // Create a setup session on the running server so the callback handler
  // can map the state param back to the correct tenantId.
  const state = await createSetupSession(tenantId);

  // Use org-scoped URL if org name is provided, otherwise personal account.
  // Include ?state= so GitHub passes it back in the redirect.
  const createUrl = orgName
    ? `https://github.com/organizations/${orgName}/settings/apps/new?state=${state}`
    : `https://github.com/settings/apps/new?state=${state}`;

  const manifestJson = JSON.stringify(manifest);

  info(`Opening browser for GitHub App creation...`);
  info(`If the browser doesn't open, visit: ${createUrl}`);
  console.log();
  info(`Manifest will be submitted automatically via the form.`);
  info(`Callback URL: ${manifest.redirect_url}`);
  console.log();

  // Build an HTML page that auto-submits the manifest form
  const formHtml = buildManifestFormPage(createUrl, manifestJson);
  const formPort = await serveFormPage(formHtml);

  try {
    const open = (await import("open")).default;
    await open(`http://localhost:${formPort}`);
  } catch {
    info(`Could not open browser. Visit: http://localhost:${formPort}`);
  }

  // Poll the database for credentials stored by the Fastify callback handler.
  const spin = spinner("Waiting for GitHub callback (via server)...");

  try {
    const credentials = await pollForCredentials(credentialResolver, tenantId, 5 * 60);

    if (!credentials) {
      spin.fail("Timed out waiting for GitHub callback");
      info("Make sure you clicked \"Create GitHub App\" on GitHub.");
      info(`The callback should hit: ${manifest.redirect_url}`);
      return { configured: false };
    }

    // Validate the credentials
    spin.text = "Validating GitHub App credentials...";
    const validation = await provider.validateCredentials(credentials);
    if (!validation.valid) {
      spin.fail(`Validation failed: ${validation.error}`);
      return { configured: false };
    }
    spin.succeed("Credentials validated");

    const appId = credentials.appId;
    const appSlug = credentials.appSlug;
    success(`GitHub App created — App ID: ${appId}, slug: ${appSlug}`);

    return { configured: true, appId, appSlug };
  } catch (err) {
    spin.fail(`GitHub manifest flow failed: ${err instanceof Error ? err.message : "Unknown error"}`);
    return { configured: false };
  }
}

async function runManualFlow(
  provider: GitHubProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<GitHubFlowResult> {
  const appId = await input({
    message: "GitHub App ID:",
    validate: (val) => (/^\d+$/.test(val) ? true : "Must be a numeric App ID"),
  });

  const keySource = await select<"file" | "paste">({
    message: "How would you like to provide the private key?",
    choices: [
      { name: "Load from .pem file", value: "file" },
      { name: "Paste the key content", value: "paste" },
    ],
  });

  let privateKey: string;
  if (keySource === "file") {
    const keyPath = await input({
      message: "Path to private key .pem file:",
      validate: async (val) => {
        try {
          await readFile(val, "utf-8");
          return true;
        } catch {
          return "File not found or not readable";
        }
      },
    });
    privateKey = await readFile(keyPath, "utf-8");
  } else {
    info("Paste the private key content (PEM format), then press Enter twice:");
    privateKey = await input({ message: "Private key (PEM):" });
  }

  const webhookSecret = await input({
    message: "Webhook secret (leave empty to generate):",
  });

  const credentials: Record<string, string> = {
    appId,
    privateKey,
    webhookSecret: webhookSecret || (await import("node:crypto")).randomBytes(32).toString("hex"),
  };

  // Validate
  const spin = spinner("Validating credentials...");
  const validation = await provider.validateCredentials(credentials);
  if (!validation.valid) {
    spin.fail(`Validation failed: ${validation.error}`);

    const retry = await confirm({ message: "Store anyway?", default: false });
    if (!retry) return { configured: false };
  } else {
    spin.succeed("Credentials validated");
  }

  // Store
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("github", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  return { configured: true, appId };
}

// --- Helper: Create a setup session via the running ingestion server ---

async function createSetupSession(tenantId: string): Promise<string> {
  const port = process.env.PORT || "3000";
  const res = await fetch(
    `http://localhost:${port}/api/admin/integrations/github/manifest?tenantId=${encodeURIComponent(tenantId)}`,
    { method: "POST" },
  );
  if (!res.ok) {
    throw new Error(`Failed to create setup session: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { state: string };
  return data.state;
}

// --- Helper: Poll DB for credentials stored by the Fastify callback handler ---

async function pollForCredentials(
  credentialResolver: CredentialResolver,
  tenantId: string,
  maxSeconds: number,
): Promise<Record<string, string> | null> {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < maxSeconds) {
    try {
      const creds = await credentialResolver.resolve("github", tenantId);
      if (creds && creds.appId) {
        return creds;
      }
    } catch {
      // Not stored yet
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

// --- Helper: Serve a one-time HTML form page ---

function buildManifestFormPage(createUrl: string, manifestJson: string): string {
  return `<!DOCTYPE html>
<html>
<head><title>ticket-to-pr — GitHub App Setup</title></head>
<body>
  <p>Redirecting to GitHub...</p>
  <form id="form" action="${createUrl}" method="post">
    <input type="hidden" name="manifest" value='${manifestJson.replace(/'/g, "&#39;")}' />
  </form>
  <script>document.getElementById('form').submit();</script>
</body>
</html>`;
}

function serveFormPage(html: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
      // Auto-close after serving
      setTimeout(() => server.close(), 1000);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve(port);
    });
    server.on("error", reject);
  });
}
