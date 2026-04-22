import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { select, input, confirm } from "@inquirer/prompts";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { GChatProvider } from "../../integrations/gchat/provider.js";
import type { Config } from "../../config.js";
import { heading, success, error, info, spinner, warn } from "../ui.js";

export interface GChatFlowResult {
  configured: boolean;
  projectId?: string;
}

export async function runGChatFlow(
  provider: GChatProvider,
  credentialResolver: CredentialResolver,
  config: Config,
  tenantId: string,
  baseUrl: string,
): Promise<GChatFlowResult> {
  heading("Google Chat");

  const method = await select<"upload" | "oauth">({
    message: "How would you like to configure Google Chat?",
    choices: [
      { name: "Upload service account key (JSON file)", value: "upload" },
      { name: "Automated GCP setup (opens browser for OAuth)", value: "oauth" },
    ],
  });

  if (method === "upload") {
    return runUploadFlow(provider, credentialResolver, tenantId, baseUrl);
  }

  return runOAuthFlow(provider, credentialResolver, config, tenantId, baseUrl);
}

async function runUploadFlow(
  provider: GChatProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
): Promise<GChatFlowResult> {
  const keyPath = await input({
    message: "Path to service account key JSON file:",
    validate: async (val) => {
      try {
        const content = await readFile(val, "utf-8");
        const parsed = JSON.parse(content);
        if (!parsed.client_email || !parsed.private_key || !parsed.project_id) {
          return "Invalid service account key: missing client_email, private_key, or project_id";
        }
        return true;
      } catch (err) {
        if (err instanceof SyntaxError) return "File is not valid JSON";
        return "File not found or not readable";
      }
    },
  });

  const keyContent = await readFile(keyPath, "utf-8");
  const parsed = JSON.parse(keyContent);
  const credentials: Record<string, string> = {
    serviceAccountKey: keyContent,
    gcpProjectId: parsed.project_id,
  };

  // Validate
  const validateSpin = spinner("Validating service account key...");
  const validation = await provider.validateCredentials(credentials);
  if (!validation.valid) {
    validateSpin.fail(`Validation failed: ${validation.error}`);
    return { configured: false };
  }
  validateSpin.succeed(`Valid service account: ${parsed.client_email}`);

  // Store
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("gchat", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  // Display webhook info
  console.log();
  info("Configure your Google Chat App in the GCP Console:");
  console.log(`    https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${parsed.project_id}`);
  console.log();
  info("Set the webhook URL to:");
  console.log(`    ${baseUrl}/webhooks/gchat`);
  info("Google Chat will verify requests with a signed bearer token in the Authorization header.");
  console.log();

  success(`Google Chat configured (project: ${parsed.project_id})`);

  return { configured: true, projectId: parsed.project_id };
}

async function runOAuthFlow(
  provider: GChatProvider,
  credentialResolver: CredentialResolver,
  config: Config,
  tenantId: string,
  baseUrl: string,
): Promise<GChatFlowResult> {
  const clientId = config.GCHAT_OAUTH_CLIENT_ID;
  const clientSecret = config.GCHAT_OAUTH_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    error("Google OAuth client credentials not configured.");
    info("Set GCHAT_OAUTH_CLIENT_ID and GCHAT_OAUTH_CLIENT_SECRET, or use the file upload method.");
    return { configured: false };
  }

  const gcpProjectId = await input({
    message: "GCP Project ID:",
    validate: (val) => (val.length > 0 ? true : "Project ID is required"),
  });

  // Start local server to capture OAuth callback
  const { port, tokenPromise, shutdown } = startOAuthCallbackServer();

  const redirectUri = `http://localhost:${port}/callback`;
  const authUrl =
    `https://accounts.google.com/o/oauth2/v2/auth?` +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: [
        "https://www.googleapis.com/auth/cloud-platform",
        "https://www.googleapis.com/auth/chat.bot",
      ].join(" "),
      access_type: "offline",
      prompt: "consent",
    }).toString();

  info("Opening browser for Google OAuth...");

  try {
    const open = (await import("open")).default;
    await open(authUrl);
  } catch {
    info(`Could not open browser. Visit: ${authUrl}`);
  }

  info("Waiting for OAuth callback...");

  try {
    const code = await tokenPromise;
    await shutdown();

    // Exchange code for tokens
    const exchangeSpin = spinner("Exchanging authorization code...");
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    });

    if (!tokenResponse.ok) {
      exchangeSpin.fail("Token exchange failed");
      error(`Google returned ${tokenResponse.status}`);
      return { configured: false };
    }

    const tokenData = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token?: string;
    };
    exchangeSpin.succeed("Authorization code exchanged");

    // Run GCP automation (enable Chat API, create service account)
    const automationSpin = spinner("Setting up GCP resources...");

    // Store the OAuth tokens temporarily so the provider can use them
    const tempCreds: Record<string, string> = {
      googleAccessToken: tokenData.access_token,
      oauthClientId: clientId,
      oauthClientSecret: clientSecret,
    };
    if (config.ALLOW_INSECURE_GCHAT_WEBHOOK_TOKEN) {
      tempCreds.webhookToken = randomBytes(32).toString("hex");
    }
    if (tokenData.refresh_token) {
      tempCreds.oauthRefreshToken = tokenData.refresh_token;
    }
    await credentialResolver.store("gchat", tenantId, tempCreds);

    // Call GCP automation via the provider's internal method
    // We'll make the HTTP calls directly since automateGcpSetup is private
    const accessToken = tokenData.access_token;
    const automationResult = await automateGcpSetupDirect(
      accessToken,
      gcpProjectId,
      baseUrl,
    );

    if (!automationResult.success) {
      automationSpin.fail(`GCP setup failed: ${automationResult.message}`);
      warn("OAuth credentials were stored. You can retry GCP setup later via the admin dashboard.");
      return { configured: false };
    }

    automationSpin.succeed("GCP resources created");

    // Store final credentials
    const finalCreds: Record<string, string> = {
      ...tempCreds,
      ...(automationResult.credentials ?? {}),
      gcpProjectId,
    };
    if (automationResult.serviceAccountKey) {
      finalCreds.serviceAccountKey = automationResult.serviceAccountKey;
    }
    await credentialResolver.store("gchat", tenantId, finalCreds);

    // Display manual steps
    if (automationResult.manualSteps?.length) {
      console.log();
      info("Complete these manual steps:");
      for (const step of automationResult.manualSteps) {
        console.log(`    - ${step}`);
      }
    }

    success(`Google Chat configured (project: ${gcpProjectId})`);
    return { configured: true, projectId: gcpProjectId };
  } catch (err) {
    await shutdown();
    error(`OAuth flow failed: ${err instanceof Error ? err.message : "Unknown error"}`);
    return { configured: false };
  }
}

// --- Direct GCP automation (mirrors GChatProvider.automateGcpSetup) ---

interface GcpAutomationResult {
  success: boolean;
  message: string;
  credentials?: Record<string, string>;
  serviceAccountKey?: string;
  manualSteps?: string[];
}

async function automateGcpSetupDirect(
  accessToken: string,
  projectId: string,
  baseUrl: string,
): Promise<GcpAutomationResult> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  // Step 1: Enable required APIs (Chat API + IAM API)
  const apisToEnable = ["chat.googleapis.com", "iam.googleapis.com"];
  for (const api of apisToEnable) {
    const enableResponse = await fetch(
      `https://serviceusage.googleapis.com/v1/projects/${projectId}/services/${api}:enable`,
      { method: "POST", headers },
    );
    if (!enableResponse.ok && enableResponse.status !== 409) {
      // Continue — it might already be enabled
    }
  }

  // Wait briefly for API enablement to propagate
  await new Promise((resolve) => setTimeout(resolve, 3000));

  // Step 2: Create service account
  const saName = `ticket-to-pr-${Date.now().toString(36).slice(-6)}`;
  const saResponse = await fetch(
    `https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        accountId: saName,
        serviceAccount: {
          displayName: "ticket-to-pr Chat Bot",
          description: "Service account for ticket-to-pr Google Chat integration",
        },
      }),
    },
  );

  if (!saResponse.ok) {
    const body = await saResponse.text();
    return { success: false, message: `Failed to create service account: ${saResponse.status} — ${body}` };
  }

  const saData = (await saResponse.json()) as { email: string };

  // Step 3: Generate key
  const keyResponse = await fetch(
    `https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts/${saData.email}/keys`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ keyAlgorithm: "KEY_ALG_RSA_2048" }),
    },
  );

  if (!keyResponse.ok) {
    const body = await keyResponse.text();
    return { success: false, message: `Failed to generate key: ${keyResponse.status} — ${body}` };
  }

  const keyData = (await keyResponse.json()) as { privateKeyData: string };
  const serviceAccountKey = Buffer.from(keyData.privateKeyData, "base64").toString("utf-8");
  return {
    success: true,
    message: "Service account created and Chat API enabled",
    credentials: {
      webhookEndpoint: `${baseUrl}/webhooks/gchat`,
      serviceAccountEmail: saData.email,
    },
    serviceAccountKey,
    manualSteps: [
      `Configure the Chat App in GCP Console: https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${projectId}`,
      `Set the webhook URL to: ${baseUrl}/webhooks/gchat`,
      "Use Google Chat bearer authentication instead of a shared query token",
      "Set the app to respond to @mentions and direct messages",
    ],
  };
}

// --- Helper: OAuth callback server ---

function startOAuthCallbackServer(): {
  port: number;
  tokenPromise: Promise<string>;
  shutdown: () => Promise<void>;
} {
  let resolveToken: (code: string) => void;
  let rejectToken: (err: Error) => void;

  const tokenPromise = new Promise<string>((res, rej) => {
    resolveToken = res;
    rejectToken = rej;
  });

  const timeout = setTimeout(() => {
    rejectToken(new Error("Timed out waiting for OAuth callback"));
    server.close();
  }, 5 * 60 * 1000);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      const callbackError = url.searchParams.get("error");

      if (callbackError) {
        clearTimeout(timeout);
        rejectToken(new Error(`OAuth error: ${callbackError}`));
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<h1>Error</h1><p>${callbackError}</p><p>You can close this window.</p>`);
        return;
      }

      if (!code) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end("<h1>Missing authorization code</h1>");
        return;
      }

      clearTimeout(timeout);
      resolveToken(code);
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h1>Authorization complete!</h1><p>You can close this window and return to the terminal.</p>");
    }
  });

  server.listen(0);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    tokenPromise,
    shutdown: () => new Promise<void>((res) => server.close(() => res())),
  };
}
