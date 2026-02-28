import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
  AutomationResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import { tenants } from "../../db/schema.js";
import { logger, type Logger } from "../../shared/logger.js";

export class GChatProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "gchat",
    name: "Google Chat",
    description:
      "Connect Google Chat to receive messages as tickets. Requires a GCP project with Chat API enabled.",
    icon: "gchat",
    category: "source",
    setupMethods: ["oauth", "file_upload", "guided"],
    configFields: [
      {
        key: "webhookToken",
        label: "Webhook Verification Token",
        type: "password",
        required: true,
        helpText: "Token to verify incoming Chat webhook requests",
      },
      {
        key: "serviceAccountKey",
        label: "Service Account Key (JSON)",
        type: "password",
        required: true,
        helpText: "Upload a service account key or use OAuth to auto-create one",
      },
      {
        key: "gcpProjectId",
        label: "GCP Project ID",
        type: "text",
        required: false,
        helpText: "For automated GCP setup via OAuth",
      },
    ],
    docsUrl: "https://developers.google.com/workspace/chat/api/reference/rest",
  };

  private credentialResolver: CredentialResolver | null = null;
  private tenantResolver: TenantResolver | null = null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
  ) {}

  setCredentialResolver(resolver: CredentialResolver): void {
    this.credentialResolver = resolver;
  }

  setTenantResolver(resolver: TenantResolver): void {
    this.tenantResolver = resolver;
  }

  async initialize(_credentials: Record<string, string>): Promise<void> {
    // Stateless
  }

  registerRoutes(app: FastifyInstance): void {
    // POST /api/admin/integrations/gchat/upload-service-account — file upload fallback
    app.post("/api/admin/integrations/gchat/upload-service-account", async (request, reply) => {
      const log = logger.child({ integration: "gchat", flow: "upload-sa" });
      const body = request.body as {
        tenantId?: string;
        serviceAccountKey?: string;
      };

      const tenantId = body?.tenantId ?? await this.getDefaultTenantId();
      const keyJson = body?.serviceAccountKey;

      if (!keyJson) {
        return reply.status(400).send({ error: "serviceAccountKey is required" });
      }

      // Validate the key JSON structure
      try {
        const parsed = JSON.parse(keyJson);
        if (!parsed.client_email || !parsed.private_key || !parsed.project_id) {
          return reply.status(400).send({
            error: "Invalid service account key: missing client_email, private_key, or project_id",
          });
        }

        // Auto-generate webhook token if not provided
        const webhookToken = randomBytes(32).toString("hex");

        const credentials: Record<string, string> = {
          serviceAccountKey: keyJson,
          gcpProjectId: parsed.project_id,
          webhookToken,
        };

        if (this.credentialResolver) {
          await this.credentialResolver.store("gchat", tenantId, credentials);
        }

        log.info(
          { tenantId, projectId: parsed.project_id },
          "GChat service account key uploaded",
        );

        return reply.send({
          success: true,
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          webhookToken,
        });
      } catch (err) {
        if (err instanceof SyntaxError) {
          return reply.status(400).send({ error: "Invalid JSON in service account key" });
        }
        log.error({ error: err }, "Failed to process service account key");
        return reply.status(500).send({ error: "Internal error" });
      }
    });

    // POST /api/admin/integrations/gchat/oauth/exchange — exchange auth code from GIS popup
    app.post("/api/admin/integrations/gchat/oauth/exchange", async (request, reply) => {
      const body = request.body as {
        code?: string;
        tenantId?: string;
        gcpProjectId?: string;
        oauthClientId?: string;
        oauthClientSecret?: string;
      };
      const log = logger.child({ integration: "gchat", flow: "oauth-exchange" });

      const code = body?.code;
      const tenantId = body?.tenantId ?? await this.getDefaultTenantId();
      const gcpProjectId = body?.gcpProjectId;

      if (!code) {
        return reply.status(400).send({ error: "Authorization code is required" });
      }

      // Accept client credentials from the request (guided wizard) or fall back to env vars
      const clientId = body?.oauthClientId || this.config.GCHAT_OAUTH_CLIENT_ID;
      const clientSecret = body?.oauthClientSecret || this.config.GCHAT_OAUTH_CLIENT_SECRET;

      if (!clientId || !clientSecret) {
        return reply.status(400).send({ error: "OAuth client ID and secret are required" });
      }

      try {
        // Exchange code for tokens using "postmessage" redirect_uri (GIS popup flow)
        const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: "postmessage",
            grant_type: "authorization_code",
          }).toString(),
        });

        if (!tokenResponse.ok) {
          const errorBody = await tokenResponse.text();
          log.error({ status: tokenResponse.status, body: errorBody }, "Google token exchange failed");
          return reply.status(400).send({ error: "Token exchange failed" });
        }

        const tokenData = (await tokenResponse.json()) as {
          access_token: string;
          refresh_token?: string;
        };

        const webhookToken = randomBytes(32).toString("hex");

        const credentials: Record<string, string> = {
          googleAccessToken: tokenData.access_token,
          oauthClientId: clientId,
          oauthClientSecret: clientSecret,
          webhookToken,
        };
        if (tokenData.refresh_token) {
          credentials.googleRefreshToken = tokenData.refresh_token;
        }

        if (this.credentialResolver) {
          await this.credentialResolver.store("gchat", tenantId, credentials);
        }

        log.info({ tenantId }, "GChat OAuth completed via popup flow");

        // If a GCP project was provided, run the automation
        if (gcpProjectId) {
          try {
            const automationResult = await this.automateGcpSetup(
              tokenData.access_token,
              gcpProjectId,
              tenantId,
              log,
            );

            return reply.send({
              success: true,
              message: automationResult.success
                ? automationResult.message
                : `OAuth succeeded but GCP setup failed: ${automationResult.message}`,
              webhookInfo: automationResult.credentials
                ? {
                    token: automationResult.credentials.webhookToken ?? webhookToken,
                    projectId: gcpProjectId,
                  }
                : { token: webhookToken, projectId: gcpProjectId },
              manualSteps: automationResult.manualSteps,
            });
          } catch (err) {
            log.error({ error: err }, "GCP automation failed after OAuth");
            return reply.send({
              success: true,
              message: "OAuth succeeded but GCP automation failed. You can retry from the dashboard.",
              webhookInfo: { token: webhookToken, projectId: gcpProjectId },
            });
          }
        }

        return reply.send({
          success: true,
          message: "Google OAuth connected!",
          webhookInfo: { token: webhookToken },
        });
      } catch (err) {
        log.error({ error: err }, "GChat OAuth exchange error");
        return reply.status(500).send({ error: "OAuth exchange failed" });
      }
    });

    // POST /api/admin/integrations/gchat/gcp-setup — automate GCP setup using OAuth token
    app.post("/api/admin/integrations/gchat/gcp-setup", async (request, reply) => {
      const body = request.body as { tenantId?: string; gcpProjectId?: string };
      const tenantId = body?.tenantId ?? await this.getDefaultTenantId();
      const gcpProjectId = body?.gcpProjectId;
      const log = logger.child({ integration: "gchat", flow: "gcp-setup" });

      if (!gcpProjectId) {
        return reply.status(400).send({ error: "gcpProjectId is required" });
      }

      const creds = this.credentialResolver
        ? await this.credentialResolver.resolve("gchat", tenantId)
        : {};
      const accessToken = creds.googleAccessToken;

      if (!accessToken) {
        return reply.status(400).send({ error: "Complete OAuth first" });
      }

      try {
        const result = await this.automateGcpSetup(
          accessToken,
          gcpProjectId,
          tenantId,
          log,
        );
        return reply.send(result);
      } catch (err) {
        log.error({ error: err }, "GCP setup automation failed");
        return reply.status(500).send({
          success: false,
          message: err instanceof Error ? err.message : "GCP setup failed",
        });
      }
    });
  }

  private async automateGcpSetup(
    accessToken: string,
    projectId: string,
    tenantId: string,
    log: Logger,
  ): Promise<AutomationResult> {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    // Step 1: Enable required APIs (Chat API + IAM API)
    const apisToEnable = ["chat.googleapis.com", "iam.googleapis.com"];
    for (const api of apisToEnable) {
      log.info({ projectId, api }, "Enabling API");
      const enableResponse = await fetch(
        `https://serviceusage.googleapis.com/v1/projects/${projectId}/services/${api}:enable`,
        { method: "POST", headers },
      );
      if (!enableResponse.ok && enableResponse.status !== 409) {
        const body = await enableResponse.text();
        log.warn({ status: enableResponse.status, body, api }, "Failed to enable API");
      }
    }

    // Wait briefly for API enablement to propagate
    await new Promise((resolve) => setTimeout(resolve, 3000));

    // Step 2: Create service account
    const saName = `ticket-to-pr-${Date.now().toString(36).slice(-6)}`;
    log.info({ projectId, saName }, "Creating service account");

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
      return {
        success: false,
        message: `Failed to create service account: ${saResponse.status} — ${body}`,
      };
    }

    const saData = (await saResponse.json()) as { email: string; uniqueId: string };

    // Step 3: Generate key (retry with backoff — SA creation can take a few seconds to propagate)
    log.info({ saEmail: saData.email }, "Generating service account key");
    let keyResponse: Response | null = null;
    let lastError = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) {
        const delay = attempt * 2000;
        log.info({ attempt, delay }, "Retrying key generation after delay");
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      keyResponse = await fetch(
        `https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts/${saData.email}/keys`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ keyAlgorithm: "KEY_ALG_RSA_2048" }),
        },
      );
      if (keyResponse.ok) break;
      lastError = await keyResponse.text();
      if (keyResponse.status !== 404) break; // Only retry on 404 (propagation delay)
    }

    if (!keyResponse || !keyResponse.ok) {
      return {
        success: false,
        message: `Failed to generate service account key: ${keyResponse?.status} — ${lastError}`,
      };
    }

    const keyData = (await keyResponse.json()) as {
      privateKeyData: string;
    };

    // privateKeyData is base64-encoded JSON key
    const serviceAccountKey = Buffer.from(keyData.privateKeyData, "base64").toString("utf-8");
    const webhookToken = randomBytes(32).toString("hex");

    // Store credentials
    const credentials: Record<string, string> = {
      serviceAccountKey,
      gcpProjectId: projectId,
      webhookToken,
      serviceAccountEmail: saData.email,
    };

    if (this.credentialResolver) {
      await this.credentialResolver.store("gchat", tenantId, credentials);
    }

    const baseUrl = this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`;

    log.info({ tenantId, projectId, saEmail: saData.email }, "GCP setup completed");

    return {
      success: true,
      message: "Service account created and Chat API enabled",
      credentials: {
        webhookToken,
        serviceAccountEmail: saData.email,
      },
      manualSteps: [
        `Configure the Chat App in GCP Console: https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${projectId}`,
        `Set the webhook URL to: ${baseUrl}/webhooks/gchat?token=${webhookToken}`,
        "Set the app to respond to @mentions and direct messages",
      ],
    };
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("gchat", tenantId)
      : {};

    const hasServiceAccount =
      !!creds.serviceAccountKey || !!creds.serviceAccountKeyPath || !!this.config.GCHAT_SERVICE_ACCOUNT_KEY_PATH;
    const hasWebhookToken =
      !!creds.webhookToken || !!this.config.GCHAT_WEBHOOK_TOKEN;

    if (!hasServiceAccount && !hasWebhookToken) {
      return {
        healthy: false,
        message: "Google Chat not configured",
        checkedAt: new Date().toISOString(),
      };
    }

    // Basic check — verify the service account key is valid JSON (if stored in DB)
    if (creds.serviceAccountKey) {
      try {
        const parsed = JSON.parse(creds.serviceAccountKey);
        return {
          healthy: true,
          message: `Connected with service account ${parsed.client_email ?? "unknown"}`,
          details: { projectId: parsed.project_id },
          checkedAt: new Date().toISOString(),
        };
      } catch {
        return {
          healthy: false,
          message: "Service account key is invalid JSON",
          checkedAt: new Date().toISOString(),
        };
      }
    }

    // Env var fallback — just check file exists
    return {
      healthy: hasServiceAccount && hasWebhookToken,
      message: hasServiceAccount && hasWebhookToken
        ? "Google Chat configured via environment variables"
        : "Partial configuration — check service account and webhook token",
      checkedAt: new Date().toISOString(),
    };
  }

  async validateCredentials(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }> {
    if (!credentials.serviceAccountKey && !credentials.serviceAccountKeyPath) {
      return { valid: false, error: "Missing service account key" };
    }

    if (credentials.serviceAccountKey) {
      try {
        const parsed = JSON.parse(credentials.serviceAccountKey);
        if (!parsed.client_email || !parsed.private_key) {
          return { valid: false, error: "Invalid service account key structure" };
        }
        return { valid: true };
      } catch {
        return { valid: false, error: "Service account key is not valid JSON" };
      }
    }

    return { valid: true };
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("gchat", tenantId);
    }
  }

  /** Look up the first active tenant (the GitHub org) instead of falling back to "default". */
  private async getDefaultTenantId(): Promise<string> {
    try {
      const [first] = await this.db
        .select({ tenantId: tenants.tenantId })
        .from(tenants)
        .where(eq(tenants.status, "active"))
        .limit(1);
      if (first) return first.tenantId;
    } catch {
      // Table might not exist yet
    }
    return "default";
  }
}
