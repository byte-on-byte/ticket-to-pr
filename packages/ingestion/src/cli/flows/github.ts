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

  // Start a temporary local HTTP server to capture the callback
  const { port, credentials: credsPromise, shutdown } = await startCallbackServer(baseUrl);
  const callbackUrl = `http://localhost:${port}/callback`;

  // Override the manifest redirect to point to our local server
  manifest.redirect_url = callbackUrl;
  manifest.callback_urls = [callbackUrl];

  const manifestJson = JSON.stringify(manifest);

  // Use org-scoped URL if org name is provided, otherwise personal account
  const createUrl = orgName
    ? `https://github.com/organizations/${orgName}/settings/apps/new`
    : `https://github.com/settings/apps/new`;

  info(`Opening browser for GitHub App creation...`);
  info(`If the browser doesn't open, visit: ${createUrl}`);
  console.log();
  info(`Manifest will be submitted automatically via the form.`);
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

  info("Waiting for GitHub callback...");
  console.log();

  try {
    const credentials = await credsPromise;
    await shutdown();

    // Validate the credentials
    const spin = spinner("Validating GitHub App credentials...");
    const validation = await provider.validateCredentials(credentials);
    if (!validation.valid) {
      spin.fail(`Validation failed: ${validation.error}`);
      return { configured: false };
    }
    spin.succeed("Credentials validated");

    // Store credentials
    const storeSpin = spinner("Storing credentials...");
    await credentialResolver.store("github", tenantId, credentials);
    storeSpin.succeed("Credentials stored encrypted in database");

    const appId = credentials.appId;
    const appSlug = credentials.appSlug;
    success(`GitHub App created — App ID: ${appId}, slug: ${appSlug}`);

    return { configured: true, appId, appSlug };
  } catch (err) {
    await shutdown();
    error(`GitHub manifest flow failed: ${err instanceof Error ? err.message : "Unknown error"}`);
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

// --- Helper: Temporary HTTP server for manifest callback ---

interface CallbackServer {
  port: number;
  credentials: Promise<Record<string, string>>;
  shutdown: () => Promise<void>;
}

function startCallbackServer(baseUrl: string): Promise<CallbackServer> {
  return new Promise((resolve, reject) => {
    let resolveCredentials: (creds: Record<string, string>) => void;
    let rejectCredentials: (err: Error) => void;

    const credentialsPromise = new Promise<Record<string, string>>((res, rej) => {
      resolveCredentials = res;
      rejectCredentials = rej;
    });

    // Timeout after 5 minutes
    const timeout = setTimeout(() => {
      rejectCredentials(new Error("Timed out waiting for GitHub callback"));
      server.close();
    }, 5 * 60 * 1000);

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost`);

      if (url.pathname === "/callback") {
        const code = url.searchParams.get("code");
        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end("<h1>Missing code parameter</h1>");
          return;
        }

        try {
          // Exchange code for app credentials
          const response = await fetch(
            `https://api.github.com/app-manifests/${code}/conversions`,
            {
              method: "POST",
              headers: {
                Accept: "application/vnd.github+json",
                "User-Agent": "ticket-to-pr-cli",
              },
            },
          );

          if (!response.ok) {
            const body = await response.text();
            throw new Error(`GitHub API returned ${response.status}: ${body}`);
          }

          const appData = (await response.json()) as {
            id: number;
            slug: string;
            pem: string;
            webhook_secret: string;
            client_id: string;
            client_secret: string;
            owner: { login: string };
          };

          const credentials: Record<string, string> = {
            appId: String(appData.id),
            appSlug: appData.slug,
            privateKey: appData.pem,
            webhookSecret: appData.webhook_secret,
            clientId: appData.client_id,
            clientSecret: appData.client_secret,
            ownerLogin: appData.owner.login,
          };

          clearTimeout(timeout);
          resolveCredentials(credentials);

          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(
            `<h1>GitHub App Created!</h1>` +
            `<p>App ID: ${appData.id}, slug: ${appData.slug}</p>` +
            `<p>You can close this window and return to the terminal.</p>`,
          );
        } catch (err) {
          clearTimeout(timeout);
          rejectCredentials(err instanceof Error ? err : new Error(String(err)));
          res.writeHead(500, { "Content-Type": "text/html" });
          res.end(`<h1>Error</h1><p>${err instanceof Error ? err.message : "Unknown error"}</p>`);
        }
      }
    });

    server.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        credentials: credentialsPromise,
        shutdown: () => new Promise<void>((res) => server.close(() => res())),
      });
    });

    server.on("error", reject);
  });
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
    server.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve(port);
    });
    server.on("error", reject);
  });
}
