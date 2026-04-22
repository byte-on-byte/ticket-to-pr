import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
  AutomationResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import { setupSessions } from "../../db/schema.js";
import { logger } from "../../shared/logger.js";
import {
  resolveConfiguredTenantId,
  resolveOperationalTenantId,
} from "../../services/tenant-context.js";
import { resolveAuthorizedTenantId } from "../../admin/security.js";

export class ZendeskProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "zendesk",
    name: "Zendesk",
    description:
      "Connect Zendesk to receive support tickets via webhook and post updates as internal notes.",
    icon: "zendesk",
    category: "source",
    setupMethods: ["oauth", "api_key"],
    configFields: [
      {
        key: "subdomain",
        label: "Zendesk Subdomain",
        type: "text",
        required: true,
        placeholder: "your-company",
        helpText: "The subdomain from your-company.zendesk.com",
      },
      {
        key: "email",
        label: "Agent Email",
        type: "email",
        required: true,
        helpText: "The Zendesk agent email for API access",
      },
      {
        key: "apiToken",
        label: "API Token",
        type: "password",
        required: true,
        helpText: "Generated in Zendesk Admin > Channels > API",
      },
      {
        key: "oauthClientId",
        label: "OAuth Client ID",
        type: "text",
        required: false,
        helpText: "For OAuth flow (optional, alternative to API token)",
      },
      {
        key: "oauthClientSecret",
        label: "OAuth Client Secret",
        type: "password",
        required: false,
        helpText: "For OAuth flow (optional)",
      },
    ],
    docsUrl: "https://developer.zendesk.com/api-reference/",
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
    // Stateless — credentials resolved per-request
  }

  registerRoutes(app: FastifyInstance): void {
    // POST /api/admin/integrations/zendesk/oauth/start
    app.post("/api/admin/integrations/zendesk/oauth/start", async (request, reply) => {
      const body = request.body as { subdomain?: string; tenantId?: string };
      const subdomain = body?.subdomain;
      const tenantId = await resolveAuthorizedTenantId(
        request,
        this.db,
        body?.tenantId ?? resolveConfiguredTenantId(this.config),
      );

      if (!subdomain) {
        return reply.status(400).send({ error: "subdomain is required" });
      }

      // Need OAuth client credentials in config or stored
      const clientId = this.config.GCHAT_OAUTH_CLIENT_ID; // TODO: separate zendesk oauth vars
      const creds = this.credentialResolver
        ? await this.credentialResolver.resolve("zendesk", tenantId)
        : {};
      const oauthClientId = creds.oauthClientId ?? clientId;

      if (!oauthClientId) {
        return reply.status(400).send({
          error: "OAuth client ID not configured. Use API token setup instead.",
        });
      }

      const state = randomBytes(16).toString("hex");
      const baseUrl = this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`;
      const redirectUri = `${baseUrl}/api/admin/integrations/zendesk/oauth/callback`;

      await this.db.insert(setupSessions).values({
        integrationId: "zendesk",
        tenantId,
        state,
        redirectUri,
        metadata: { subdomain },
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      });

      const authUrl =
        `https://${subdomain}.zendesk.com/oauth/authorizations/new?` +
        new URLSearchParams({
          response_type: "code",
          redirect_uri: redirectUri,
          client_id: oauthClientId,
          scope: "read write",
          state,
        }).toString();

      return reply.send({ authUrl, state });
    });

    // GET /api/admin/integrations/zendesk/oauth/callback
    app.get("/api/admin/integrations/zendesk/oauth/callback", async (request, reply) => {
      const { code, state } = request.query as { code?: string; state?: string };
      const log = logger.child({ integration: "zendesk", flow: "oauth-callback" });

      if (!code || !state) {
        return reply.status(400).send({ error: "Missing code or state" });
      }

      const { eq } = await import("drizzle-orm");
      const [session] = await this.db
        .select()
        .from(setupSessions)
        .where(eq(setupSessions.state, state))
        .limit(1);

      if (!session) {
        return reply.status(400).send({ error: "Invalid or expired state" });
      }

      if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.status(400).send({ error: "Invalid or expired state" });
      }

      await resolveAuthorizedTenantId(request, this.db, session.tenantId);

      const metadata = session.metadata as { subdomain?: string } | null;
      const subdomain = metadata?.subdomain;
      if (!subdomain) {
        return reply.status(400).send({ error: "Missing subdomain in session" });
      }

      try {
        const creds = this.credentialResolver
          ? await this.credentialResolver.resolve("zendesk", session.tenantId)
          : {};

        const tokenResponse = await fetch(
          `https://${subdomain}.zendesk.com/oauth/tokens`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              grant_type: "authorization_code",
              code,
              client_id: creds.oauthClientId,
              client_secret: creds.oauthClientSecret,
              redirect_uri: session.redirectUri,
              scope: "read write",
            }),
          },
        );

        if (!tokenResponse.ok) {
          const body = await tokenResponse.text();
          log.error({ status: tokenResponse.status, body }, "Zendesk token exchange failed");
          return reply.redirect(`/admin/?setup=zendesk&status=error`);
        }

        const tokenData = (await tokenResponse.json()) as {
          access_token: string;
          token_type: string;
        };

        const credentials: Record<string, string> = {
          subdomain,
          accessToken: tokenData.access_token,
        };

        if (this.credentialResolver) {
          await this.credentialResolver.store("zendesk", session.tenantId, credentials);
        }

        // Create source connection so incoming webhooks resolve to this tenant
        if (this.tenantResolver) {
          await this.tenantResolver.resolve("zendesk", subdomain, {
            explicitTenantId: session.tenantId,
            metadata: { zendesk_subdomain: subdomain },
          });
        }

        log.info({ tenantId: session.tenantId, subdomain }, "Zendesk OAuth completed");
        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.redirect(`/admin/?setup=zendesk&status=success`);
      } catch (err) {
        log.error({ error: err }, "Zendesk OAuth callback error");
        return reply.redirect(`/admin/?setup=zendesk&status=error`);
      }
    });
  }

  async getOAuthUrl(tenantId: string, redirectUri: string): Promise<string | null> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("zendesk", tenantId)
      : {};
    const subdomain = creds.subdomain ?? this.config.ZENDESK_SUBDOMAIN;
    const clientId = creds.oauthClientId;

    if (!subdomain || !clientId) return null;

    const state = randomBytes(16).toString("hex");
    await this.db.insert(setupSessions).values({
      integrationId: "zendesk",
      tenantId,
      state,
      redirectUri,
      metadata: { subdomain },
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });

    return (
      `https://${subdomain}.zendesk.com/oauth/authorizations/new?` +
      new URLSearchParams({
        response_type: "code",
        redirect_uri: redirectUri,
        client_id: clientId,
        scope: "read write",
        state,
      }).toString()
    );
  }

  async handleOAuthCallback(
    _tenantId: string,
    _code: string,
    _state: string,
  ): Promise<Record<string, string>> {
    // Handled via registerRoutes callback
    return {};
  }

  async performSetupAutomation(
    tenantId: string,
    credentials: Record<string, string>,
    baseUrl: string,
  ): Promise<AutomationResult> {
    const log = logger.child({ integration: "zendesk", tenantId });
    const subdomain = credentials.subdomain;
    const accessToken = credentials.accessToken;
    const apiToken = credentials.apiToken;
    const email = credentials.email;

    if (!subdomain) {
      return { success: false, message: "Missing subdomain" };
    }

    // Determine auth header
    let authHeader: string;
    if (accessToken) {
      authHeader = `Bearer ${accessToken}`;
    } else if (email && apiToken) {
      authHeader = `Basic ${Buffer.from(`${email}/token:${apiToken}`).toString("base64")}`;
    } else {
      return { success: false, message: "Missing authentication credentials" };
    }

    const webhookToken = this.config.ALLOW_INSECURE_ZENDESK_WEBHOOK_TOKEN
      ? randomBytes(32).toString("hex")
      : "";
    const webhookUrl = webhookToken
      ? `${baseUrl}/webhooks/zendesk?token=${webhookToken}`
      : `${baseUrl}/webhooks/zendesk`;

    try {
      // Create webhook (request signing too — may be ignored on non-Enterprise plans)
      const webhookResponse = await fetch(
        `https://${subdomain}.zendesk.com/api/v2/webhooks`,
        {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            webhook: {
              name: "ticket-to-pr",
              endpoint: webhookUrl,
              http_method: "POST",
              request_format: "json",
              status: "active",
              signing_key: { algorithm: "SHA256" },
            },
          }),
        },
      );

      if (!webhookResponse.ok) {
        const body = await webhookResponse.text();
        log.error({ status: webhookResponse.status, body }, "Failed to create Zendesk webhook");
        return { success: false, message: `Failed to create webhook: ${webhookResponse.status}` };
      }

      const webhookData = (await webhookResponse.json()) as {
        webhook: { id: string };
      };
      const webhookId = webhookData.webhook.id;

      // Try to fetch the HMAC signing key (preferred for production security)
      let webhookSecret: string | undefined;
      const signingKeyResponse = await fetch(
        `https://${subdomain}.zendesk.com/api/v2/webhooks/${webhookId}/signing_key`,
        { headers: { Authorization: authHeader } },
      );

      if (signingKeyResponse.ok) {
        const signingKeyData = (await signingKeyResponse.json()) as {
          signing_key: { secret: string };
        };
        webhookSecret = signingKeyData.signing_key.secret;
        log.info({ webhookId }, "Retrieved HMAC signing key from Zendesk");
      } else {
        log.info({ status: signingKeyResponse.status }, "Zendesk HMAC signing not available");
      }

      if (!webhookSecret && !webhookToken) {
        return {
          success: false,
          message: "Zendesk signing secret is unavailable. Secure webhook signing is required unless insecure query-token fallback is explicitly enabled.",
        };
      }

      // Create trigger that sends ticket data to webhook.
      // Payload must match the zendeskWebhookSchema in sources/zendesk/mapper.ts.
      const triggerPayload = JSON.stringify({
        ticket: {
          id: "{{ticket.id}}",
          subject: "{{ticket.title}}",
          description: "{{ticket.description}}",
          tags: "{{ticket.tags}}",
          status: "{{ticket.status}}",
          priority: "{{ticket.priority}}",
          requester: {
            name: "{{ticket.requester.name}}",
            email: "{{ticket.requester.email}}",
          },
          group: {
            name: "{{ticket.group.name}}",
          },
          created_at: "{{ticket.created_at}}",
        },
        account: { subdomain },
      });

      const triggerResponse = await fetch(
        `https://${subdomain}.zendesk.com/api/v2/triggers`,
        {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            trigger: {
              title: "ticket-to-pr: Forward tagged tickets",
              active: true,
              conditions: {
                all: [
                  { field: "update_type", operator: "is", value: "Change" },
                  { field: "current_tags", operator: "includes", value: "auto-fix" },
                ],
              },
              actions: [
                {
                  field: "notification_webhook",
                  value: [webhookId, triggerPayload],
                },
                {
                  field: "remove_tags",
                  value: "auto-fix",
                },
              ],
            },
          }),
        },
      );

      if (!triggerResponse.ok) {
        const body = await triggerResponse.text();
        log.warn({ status: triggerResponse.status, body }, "Failed to create Zendesk trigger");

        // Still create source connection even if trigger failed
        if (this.tenantResolver) {
          await this.tenantResolver.resolve("zendesk", subdomain, {
            explicitTenantId: tenantId,
            metadata: { zendesk_subdomain: subdomain },
          });
        }

        return {
          success: true,
          message: "Webhook created but trigger creation failed. Create trigger manually.",
          credentials: {
            ...(webhookToken ? { webhookToken } : {}),
            ...(webhookSecret ? { webhookSecret } : {}),
            webhookId,
          },
          manualSteps: ["Create a trigger in Zendesk to send new tickets to the webhook"],
        };
      }

      log.info({ webhookId, tenantId }, "Zendesk webhook and trigger created");

      // Create source connection so incoming webhooks resolve to this tenant
      if (this.tenantResolver) {
        await this.tenantResolver.resolve("zendesk", subdomain, {
          explicitTenantId: tenantId,
          metadata: { zendesk_subdomain: subdomain },
        });
        log.info(
          { tenantId, subdomain },
          "Zendesk source connection created via admin setup",
        );
      }

      return {
        success: true,
        message: "Webhook and trigger created successfully",
        credentials: {
          ...(webhookToken ? { webhookToken } : {}),
          ...(webhookSecret ? { webhookSecret } : {}),
          webhookId,
        },
      };
    } catch (err) {
      log.error({ error: err }, "Zendesk setup automation failed");
      return {
        success: false,
        message: err instanceof Error ? err.message : "Setup automation failed",
      };
    }
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("zendesk", tenantId)
      : {};

    const subdomain = creds.subdomain ?? this.config.ZENDESK_SUBDOMAIN;
    const email = creds.email ?? this.config.ZENDESK_EMAIL;
    const apiToken = creds.apiToken ?? this.config.ZENDESK_API_TOKEN;
    const accessToken = creds.accessToken;

    if (!subdomain) {
      return {
        healthy: false,
        message: "Zendesk not configured — missing subdomain",
        checkedAt: new Date().toISOString(),
      };
    }

    let authHeader: string;
    if (accessToken) {
      authHeader = `Bearer ${accessToken}`;
    } else if (email && apiToken) {
      authHeader = `Basic ${Buffer.from(`${email}/token:${apiToken}`).toString("base64")}`;
    } else {
      return {
        healthy: false,
        message: "Missing Zendesk authentication credentials",
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const response = await fetch(
        `https://${subdomain}.zendesk.com/api/v2/users/me.json`,
        {
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
        },
      );

      if (response.ok) {
        const data = (await response.json()) as { user?: { name?: string } };
        return {
          healthy: true,
          message: `Connected as ${data.user?.name ?? "unknown"}`,
          details: { subdomain },
          checkedAt: new Date().toISOString(),
        };
      }

      return {
        healthy: false,
        message: `Zendesk API returned ${response.status}`,
        details: { subdomain, status: response.status },
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        healthy: false,
        message: err instanceof Error ? err.message : "Health check failed",
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async validateCredentials(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }> {
    const { subdomain, email, apiToken, accessToken } = credentials;

    if (!subdomain) return { valid: false, error: "Missing subdomain" };
    if (!accessToken && (!email || !apiToken)) {
      return { valid: false, error: "Missing email/apiToken or accessToken" };
    }

    let authHeader: string;
    if (accessToken) {
      authHeader = `Bearer ${accessToken}`;
    } else {
      authHeader = `Basic ${Buffer.from(`${email}/token:${apiToken}`).toString("base64")}`;
    }

    try {
      const response = await fetch(
        `https://${subdomain}.zendesk.com/api/v2/users/me.json`,
        {
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
        },
      );

      return response.ok
        ? { valid: true }
        : { valid: false, error: `API returned ${response.status}` };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : "Connection failed",
      };
    }
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("zendesk", tenantId);
    }
  }
}
