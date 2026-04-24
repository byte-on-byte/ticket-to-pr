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
import { setupSessions, tenants } from "../../db/schema.js";
import { logger, type Logger } from "../../shared/logger.js";
import {
  resolveConfiguredTenantId,
} from "../../services/tenant-context.js";
import { requireAdminActor, resolveAuthorizedTenantId } from "../../admin/security.js";

const GCHAT_DRAFT_KEYS = [
  "draftMode",
  "draftStep",
  "draftGcpProjectId",
  "draftOauthClientId",
  "draftOauthClientSecret",
] as const;

type GChatDraftKey = (typeof GCHAT_DRAFT_KEYS)[number];

type GChatDraft = {
  mode: string | null;
  step: number;
  gcpProjectId: string;
  oauthClientId: string;
  oauthClientSecret: string;
};

type ThreadHistoryMode = "none" | "session" | "offline";

function stripDraftCredentials(
  credentials: Record<string, string>,
): Record<string, string> {
  const next = { ...credentials };
  for (const key of GCHAT_DRAFT_KEYS) {
    delete next[key];
  }
  return next;
}

async function resolveStoredCredentials(
  credentialResolver: CredentialResolver | null,
  tenantId: string,
): Promise<Record<string, string>> {
  if (!credentialResolver) {
    return {};
  }
  return credentialResolver.resolveStored("gchat", tenantId);
}

function extractDraft(
  credentials: Record<string, string>,
): GChatDraft | null {
  const mode = credentials.draftMode ?? null;
  const step = Number.parseInt(credentials.draftStep ?? "1", 10);
  const gcpProjectId = credentials.draftGcpProjectId ?? "";
  const oauthClientId = credentials.draftOauthClientId ?? "";
  const oauthClientSecret = credentials.draftOauthClientSecret ?? "";

  if (!mode && !gcpProjectId && !oauthClientId && !oauthClientSecret) {
    return null;
  }

  return {
    mode,
    step: Number.isFinite(step) && step > 0 ? step : 1,
    gcpProjectId,
    oauthClientId,
    oauthClientSecret,
  };
}

function applyDraft(
  credentials: Record<string, string>,
  draft: GChatDraft,
): Record<string, string> {
  return {
    ...stripDraftCredentials(credentials),
    draftMode: draft.mode ?? "",
    draftStep: String(draft.step),
    draftGcpProjectId: draft.gcpProjectId,
    draftOauthClientId: draft.oauthClientId,
    draftOauthClientSecret: draft.oauthClientSecret,
  };
}

function buildGChatWebhookEndpoint(baseUrl: string): string {
  return `${baseUrl}/webhooks/gchat`;
}

function buildGChatOauthCallback(baseUrl: string): string {
  return `${baseUrl}/api/admin/integrations/gchat/oauth/callback`;
}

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
        label: "Legacy Webhook Token",
        type: "password",
        required: false,
        helpText: "Optional fallback for local testing. Production should rely on Google-signed bearer verification.",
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
    app.get("/api/admin/integrations/gchat/draft", async (request, reply) => {
      const query = request.query as { tenantId?: string } | undefined;
      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        query?.tenantId ?? resolveConfiguredTenantId(this.config),
      );
      const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);

      return reply.send({
        draft: extractDraft(stored),
      });
    });

    app.post("/api/admin/integrations/gchat/draft", async (request, reply) => {
      const body = request.body as {
        tenantId?: string;
        mode?: string | null;
        step?: number;
        gcpProjectId?: string;
        oauthClientId?: string;
        oauthClientSecret?: string;
      };
      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        body?.tenantId ?? resolveConfiguredTenantId(this.config),
      );
      const draft: GChatDraft = {
        mode: body?.mode ?? null,
        step: body?.step ?? 1,
        gcpProjectId: body?.gcpProjectId ?? "",
        oauthClientId: body?.oauthClientId ?? "",
        oauthClientSecret: body?.oauthClientSecret ?? "",
      };

      const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);

      if (this.credentialResolver) {
        await this.credentialResolver.store("gchat", tenantId, applyDraft(stored, draft));
      }

      return reply.send({
        success: true,
        draft,
      });
    });

    // POST /api/admin/integrations/gchat/upload-service-account — file upload fallback
    app.post("/api/admin/integrations/gchat/upload-service-account", async (request, reply) => {
      const log = logger.child({ integration: "gchat", flow: "upload-sa" });
      const body = request.body as {
        tenantId?: string;
        serviceAccountKey?: string;
      };

      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        body?.tenantId ?? resolveConfiguredTenantId(this.config),
      );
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

        const webhookToken = this.config.ALLOW_INSECURE_GCHAT_WEBHOOK_TOKEN
          ? randomBytes(32).toString("hex")
          : "";

        const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);
        const credentials: Record<string, string> = {
          ...stripDraftCredentials(stored),
          serviceAccountKey: keyJson,
          gcpProjectId: parsed.project_id,
        };
        if (webhookToken) {
          credentials.webhookToken = webhookToken;
        }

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
          webhookEndpoint: buildGChatWebhookEndpoint(
            this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`,
          ),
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
        redirectUri?: string;
      };
      const log = logger.child({ integration: "gchat", flow: "oauth-exchange" });

      const code = body?.code;
      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        body?.tenantId ?? resolveConfiguredTenantId(this.config),
      );
      const gcpProjectId = body?.gcpProjectId;
      const redirectUri = body?.redirectUri || new URL(this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT ?? 3000}`).origin;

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
        const tokenData = await this.exchangeOauthCode({
          code,
          clientId,
          clientSecret,
          redirectUri,
          log,
        });
        const refreshToken = await this.persistOauthCredentials({
          tenantId,
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token,
          clientId,
          clientSecret,
        });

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
              message: this.buildOauthSuccessMessage(
                automationResult.success
                  ? automationResult.message
                  : `OAuth succeeded but GCP setup failed: ${automationResult.message}`,
                refreshToken ? "offline" : "session",
              ),
              webhookInfo: {
                endpoint: buildGChatWebhookEndpoint(
                  this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`,
                ),
                projectId: gcpProjectId,
              },
              threadHistoryMode: refreshToken ? "offline" : "session",
              manualSteps: automationResult.manualSteps,
            });
          } catch (err) {
            log.error({ error: err }, "GCP automation failed after OAuth");
            return reply.send({
              success: true,
              message: this.buildOauthSuccessMessage(
                "OAuth succeeded but GCP automation failed. You can retry from the dashboard.",
                refreshToken ? "offline" : "session",
              ),
              webhookInfo: {
                endpoint: buildGChatWebhookEndpoint(
                  this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`,
                ),
                projectId: gcpProjectId,
              },
              threadHistoryMode: refreshToken ? "offline" : "session",
            });
          }
        }

        return reply.send({
          success: true,
          message: this.buildOauthSuccessMessage(
            "Google OAuth connected!",
            refreshToken ? "offline" : "session",
          ),
          webhookInfo: {
            endpoint: buildGChatWebhookEndpoint(
              this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`,
            ),
          },
          threadHistoryMode: refreshToken ? "offline" : "session",
        });
      } catch (err) {
        log.error({ error: err }, "GChat OAuth exchange error");
        return reply.status(500).send({ error: "OAuth exchange failed" });
      }
    });

    app.get("/api/admin/integrations/gchat/oauth/start", async (request, reply) => {
      const query = request.query as { tenantId?: string } | undefined;
      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        query?.tenantId ?? resolveConfiguredTenantId(this.config),
      );
      const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);
      const clientId = stored.draftOauthClientId || stored.oauthClientId;
      const clientSecret = stored.draftOauthClientSecret || stored.oauthClientSecret;

      if (!clientId || !clientSecret) {
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            "Save the Google OAuth client ID and secret before continuing.",
          )}`,
        );
      }

      const state = randomBytes(16).toString("hex");
      const baseUrl = this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`;
      const redirectUri = buildGChatOauthCallback(baseUrl);
      await this.db.insert(setupSessions).values({
        integrationId: "gchat",
        tenantId,
        state,
        redirectUri,
        metadata: {
          mode: "redirect",
        },
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      });

      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", [
        "https://www.googleapis.com/auth/cloud-platform",
        "https://www.googleapis.com/auth/chat.messages.readonly",
      ].join(" "));
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
      authUrl.searchParams.set("include_granted_scopes", "true");
      authUrl.searchParams.set("state", state);

      return reply.redirect(authUrl.toString());
    });

    app.get("/api/admin/integrations/gchat/oauth/callback", async (request, reply) => {
      const { code, state, error } = request.query as {
        code?: string;
        state?: string;
        error?: string;
      };
      const log = logger.child({ integration: "gchat", flow: "oauth-callback" });

      if (error) {
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            `Google OAuth failed: ${error}`,
          )}`,
        );
      }

      if (!code || !state) {
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            "Missing Google OAuth code or state.",
          )}`,
        );
      }

      const [session] = await this.db
        .select()
        .from(setupSessions)
        .where(eq(setupSessions.state, state))
        .limit(1);

      if (!session || session.integrationId !== "gchat") {
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            "Google OAuth session is invalid or expired.",
          )}`,
        );
      }

      if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            "Google OAuth session is invalid or expired.",
          )}`,
        );
      }

      requireAdminActor(request);
      const tenantId = await resolveAuthorizedTenantId(request, this.db, session.tenantId);
      const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);
      const clientId = stored.draftOauthClientId || stored.oauthClientId;
      const clientSecret = stored.draftOauthClientSecret || stored.oauthClientSecret;
      const gcpProjectId = stored.draftGcpProjectId || stored.gcpProjectId;
      const redirectUri = session.redirectUri || buildGChatOauthCallback(
        this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`,
      );

      if (!clientId || !clientSecret) {
        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            "Google OAuth client credentials are missing from the saved setup draft.",
          )}`,
        );
      }

      try {
        const tokenData = await this.exchangeOauthCode({
          code,
          clientId,
          clientSecret,
          redirectUri,
          log,
        });
        const refreshToken = await this.persistOauthCredentials({
          tenantId,
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token,
          clientId,
          clientSecret,
        });

        if (gcpProjectId) {
          await this.automateGcpSetup(
            tokenData.access_token,
            gcpProjectId,
            tenantId,
            log,
          );
        }

        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=success&message=${encodeURIComponent(
            this.buildOauthSuccessMessage(
              "Google Chat configured successfully.",
              refreshToken ? "offline" : "session",
            ),
          )}`,
        );
      } catch (err) {
        log.error({ error: err }, "GChat OAuth callback failed");
        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.redirect(
          `/admin/?tab=webhooks&setup=gchat&status=error&message=${encodeURIComponent(
            err instanceof Error ? err.message : "Google OAuth callback failed",
          )}`,
        );
      }
    });

    // POST /api/admin/integrations/gchat/gcp-setup — automate GCP setup using OAuth token
    app.post("/api/admin/integrations/gchat/gcp-setup", async (request, reply) => {
      const body = request.body as { tenantId?: string; gcpProjectId?: string };
      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        body?.tenantId ?? resolveConfiguredTenantId(this.config),
      );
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

  private async exchangeOauthCode({
    code,
    clientId,
    clientSecret,
    redirectUri,
    log,
  }: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    log: Logger;
  }): Promise<{ access_token: string; refresh_token?: string }> {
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
      const errorBody = await tokenResponse.text();
      log.error({ status: tokenResponse.status, body: errorBody }, "Google token exchange failed");
      throw new Error("Token exchange failed");
    }

    return (await tokenResponse.json()) as {
      access_token: string;
      refresh_token?: string;
    };
  }

  private async persistOauthCredentials({
    tenantId,
    accessToken,
    refreshToken,
    clientId,
    clientSecret,
  }: {
    tenantId: string;
    accessToken: string;
    refreshToken?: string;
    clientId: string;
    clientSecret: string;
  }): Promise<string | undefined> {
    const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);
    const credentials: Record<string, string> = {
      ...stripDraftCredentials(stored),
      googleAccessToken: accessToken,
      oauthClientId: clientId,
      oauthClientSecret: clientSecret,
    };
    if (stored.webhookToken) {
      credentials.webhookToken = stored.webhookToken;
    } else if (this.config.ALLOW_INSECURE_GCHAT_WEBHOOK_TOKEN) {
      credentials.webhookToken = randomBytes(32).toString("hex");
    }
    const resolvedRefreshToken =
      refreshToken || stored.oauthRefreshToken || stored.googleRefreshToken;
    if (resolvedRefreshToken) {
      credentials.oauthRefreshToken = resolvedRefreshToken;
    }

    if (this.credentialResolver) {
      await this.credentialResolver.store("gchat", tenantId, credentials);
    }

    return resolvedRefreshToken;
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
    // Store credentials
    const stored = await resolveStoredCredentials(this.credentialResolver, tenantId);
    const credentials: Record<string, string> = {
      ...stripDraftCredentials(stored),
      serviceAccountKey,
      gcpProjectId: projectId,
      serviceAccountEmail: saData.email,
    };
    if (stored.webhookToken) {
      credentials.webhookToken = stored.webhookToken;
    } else if (this.config.ALLOW_INSECURE_GCHAT_WEBHOOK_TOKEN) {
      credentials.webhookToken = randomBytes(32).toString("hex");
    }

    if (this.credentialResolver) {
      await this.credentialResolver.store("gchat", tenantId, credentials);
    }

    const baseUrl = this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`;

    log.info({ tenantId, projectId, saEmail: saData.email }, "GCP setup completed");

    return {
      success: true,
      message: "Service account created and Chat API enabled",
      credentials: {
        webhookEndpoint: buildGChatWebhookEndpoint(baseUrl),
        serviceAccountEmail: saData.email,
      },
      manualSteps: [
        `Configure the Chat App in GCP Console: https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${projectId}`,
        `Set the webhook URL to: ${buildGChatWebhookEndpoint(baseUrl)}`,
        "Use Google Chat bearer authentication instead of a shared query token",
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
    const threadHistoryMode = this.getThreadHistoryMode(creds);
    const hasThreadReadAuth = threadHistoryMode !== "none";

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
          message: hasThreadReadAuth
            ? threadHistoryMode === "offline"
              ? `Connected with service account ${parsed.client_email ?? "unknown"} and durable Google thread-read access`
              : `Connected with service account ${parsed.client_email ?? "unknown"} and temporary Google thread-read access`
            : `Connected with service account ${parsed.client_email ?? "unknown"}; thread history reads need Google user auth or admin-approved app read scope`,
          details: {
            projectId: parsed.project_id,
            threadHistoryEnabled: hasThreadReadAuth,
            threadHistoryMode,
          },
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
      healthy: hasServiceAccount,
      message: hasServiceAccount
        ? hasThreadReadAuth
          ? threadHistoryMode === "offline"
            ? "Google Chat configured via environment variables with durable thread-history access"
            : "Google Chat configured via environment variables with temporary thread-history access"
          : "Google Chat configured via environment variables; thread history reads need additional auth"
        : "Partial configuration — check service account credentials",
      details: { threadHistoryEnabled: hasThreadReadAuth, threadHistoryMode },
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

  private getThreadHistoryMode(credentials: Record<string, string>): ThreadHistoryMode {
    if (credentials.oauthRefreshToken || credentials.googleRefreshToken) {
      return "offline";
    }
    if (credentials.googleAccessToken) {
      return "session";
    }
    return "none";
  }

  private buildOauthSuccessMessage(baseMessage: string, mode: ThreadHistoryMode): string {
    if (mode === "offline") {
      return `${baseMessage} Thread history will keep working after the current browser session ends.`;
    }
    if (mode === "session") {
      return `${baseMessage} Thread history is available for the current Google session, but reconnecting with fresh consent may still be needed for long-lived offline access.`;
    }
    return baseMessage;
  }
}
