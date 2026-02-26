import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { setupSessions } from "../../db/schema.js";
import { buildGitHubAppManifest } from "./manifest.js";
import { logger } from "../../shared/logger.js";

export class GitHubProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "github",
    name: "GitHub",
    description:
      "Create a GitHub App to receive installation webhooks and create pull requests.",
    icon: "github",
    category: "source",
    setupMethods: ["manifest"],
    configFields: [
      {
        key: "appId",
        label: "App ID",
        type: "text",
        required: true,
        helpText: "Auto-filled by manifest flow",
      },
      {
        key: "privateKey",
        label: "Private Key (PEM)",
        type: "password",
        required: true,
        helpText: "Auto-filled by manifest flow",
      },
      {
        key: "webhookSecret",
        label: "Webhook Secret",
        type: "password",
        required: true,
        helpText: "Auto-filled by manifest flow",
      },
      {
        key: "clientId",
        label: "Client ID",
        type: "text",
        required: false,
      },
      {
        key: "clientSecret",
        label: "Client Secret",
        type: "password",
        required: false,
      },
    ],
    docsUrl:
      "https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest",
  };

  private credentialResolver: CredentialResolver | null = null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
  ) {}

  setCredentialResolver(resolver: CredentialResolver): void {
    this.credentialResolver = resolver;
  }

  async initialize(_credentials: Record<string, string>): Promise<void> {
    // GitHub provider is stateless — credentials are resolved per-request
  }

  registerRoutes(app: FastifyInstance): void {
    // POST /api/admin/integrations/github/manifest — returns manifest + form data
    app.post("/api/admin/integrations/github/manifest", async (request, reply) => {
      const baseUrl = this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`;
      const manifest = buildGitHubAppManifest(baseUrl);

      // Create a setup session to track the flow
      const state = randomBytes(16).toString("hex");
      const tenantId = (request.query as Record<string, string>)?.tenantId ?? "default";

      try {
        await this.db.insert(setupSessions).values({
          integrationId: "github",
          tenantId,
          state,
          redirectUri: `${baseUrl}/api/admin/integrations/github/callback`,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000), // 15 min
        });
      } catch (err) {
        logger.error({ error: err }, "Failed to create setup session");
        return reply.status(500).send({
          error: "Failed to create setup session",
          message: err instanceof Error ? err.message : "Database error",
        });
      }

      return reply.send({
        manifest,
        state,
        createUrl: `https://github.com/settings/apps/new?state=${state}`,
      });
    });

    // GET /api/admin/integrations/github/callback — exchange code for credentials
    app.get("/api/admin/integrations/github/callback", async (request, reply) => {
      const { code, state } = request.query as { code?: string; state?: string };
      const log = logger.child({ integration: "github", flow: "manifest-callback" });

      if (!code) {
        return reply.status(400).send({ error: "Missing code parameter" });
      }

      // Look up tenant from state (if present), otherwise use default
      let tenantId = "default";
      if (state) {
        const { eq } = await import("drizzle-orm");
        const [session] = await this.db
          .select()
          .from(setupSessions)
          .where(eq(setupSessions.state, state))
          .limit(1);
        if (session) {
          tenantId = session.tenantId;
        }
      }

      try {
        // Exchange code for app credentials
        const response = await fetch(
          `https://api.github.com/app-manifests/${code}/conversions`,
          {
            method: "POST",
            headers: {
              Accept: "application/vnd.github+json",
              "User-Agent": "ticket-to-pr",
            },
          },
        );

        if (!response.ok) {
          const body = await response.text();
          log.error({ status: response.status, body }, "GitHub manifest exchange failed");
          return reply.status(502).send({ error: "GitHub manifest exchange failed" });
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

        // Store credentials if resolver is available
        if (this.credentialResolver) {
          await this.credentialResolver.store("github", tenantId, credentials);
        }

        log.info(
          { appId: appData.id, slug: appData.slug, tenantId },
          "GitHub App created via manifest flow",
        );

        // Redirect to admin UI with success
        return reply.redirect(`/admin/?setup=github&status=success`);
      } catch (err) {
        log.error({ error: err }, "GitHub manifest callback error");
        return reply.redirect(`/admin/?setup=github&status=error`);
      }
    });
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("github", tenantId)
      : {};

    const appId = creds.appId ?? this.config.GITHUB_APP_ID;

    if (!appId) {
      return {
        healthy: false,
        message: "GitHub App not configured",
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const response = await fetch(`https://api.github.com/app`, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "ticket-to-pr",
          // Note: full auth check requires JWT, this just checks API reachability
        },
      });

      // 401 is expected without auth — it means the API is reachable
      return {
        healthy: true,
        message: `GitHub App ID ${appId} configured, API reachable`,
        details: { appId, apiStatus: response.status },
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        healthy: false,
        message: `GitHub API unreachable: ${err instanceof Error ? err.message : "unknown error"}`,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async validateCredentials(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }> {
    if (!credentials.appId || !credentials.privateKey) {
      return { valid: false, error: "Missing appId or privateKey" };
    }

    try {
      const { createAppAuth } = await import("@octokit/auth-app");
      const auth = createAppAuth({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
      });
      await auth({ type: "app" });
      return { valid: true };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : "Validation failed",
      };
    }
  }
}
