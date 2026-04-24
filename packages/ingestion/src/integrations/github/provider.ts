import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { setupSessions, tenants } from "../../db/schema.js";
import { buildGitHubAppManifest } from "./manifest.js";
import { logger } from "../../shared/logger.js";
import { requireAdminActor, resolveAuthorizedTenantId, resolveAuthorizedTenantIdOrNull } from "../../admin/security.js";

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

  private async discoverInstallationId(
    tenantId: string,
    credentials: Record<string, string>,
  ): Promise<number | null> {
    if (!credentials.appId || !credentials.privateKey) {
      return null;
    }

    try {
      const { createAppAuth } = await import("@octokit/auth-app");
      const auth = createAppAuth({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
      });
      const appAuth = await auth({ type: "app" });

      const response = await fetch("https://api.github.com/app/installations", {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${appAuth.token}`,
          "User-Agent": "ticket-to-pr",
        },
      });

      if (!response.ok) {
        return null;
      }

      const installations = (await response.json()) as Array<{
        id: number;
        account?: { login?: string };
      }>;
      const match = installations.find((installation) => {
        const login = installation.account?.login;
        return login === tenantId || login === credentials.ownerLogin;
      });

      return match?.id ?? null;
    } catch {
      return null;
    }
  }

  private async reconcileInstallationId(tenantId: string): Promise<number | null> {
    if (!this.credentialResolver) {
      return null;
    }

    try {
      const credentials = await this.credentialResolver.resolve("github", tenantId);
      const installationId = await this.discoverInstallationId(tenantId, credentials);
      if (!installationId) {
        return null;
      }

      await this.db
        .update(tenants)
        .set({
          githubInstallationId: installationId,
          status: "active",
          updatedAt: new Date(),
        })
        .where(eq(tenants.tenantId, tenantId));

      return installationId;
    } catch {
      return null;
    }
  }

  registerRoutes(app: FastifyInstance): void {
    // POST /api/admin/integrations/github/manifest — returns manifest + form data
    app.post("/api/admin/integrations/github/manifest", async (request, reply) => {
      const baseUrl = this.config.SERVICE_BASE_URL ?? `http://localhost:${this.config.PORT}`;
      const body = request.body as {
        tenantId?: string;
        ownerType?: "user" | "org";
        ownerName?: string;
      } | undefined;
      const ownerType = body?.ownerType ?? "user";
      const ownerName = body?.ownerName?.trim() || undefined;

      const manifest = buildGitHubAppManifest(baseUrl);

      // Create a setup session to track the flow
      const state = randomBytes(16).toString("hex");
      const resolvedTenantId = await resolveAuthorizedTenantIdOrNull(request, this.db, body?.tenantId ?? null);
      const bootstrapTenantId = resolvedTenantId
        ?? ownerName
        ?? `github-bootstrap-${state}`;

      try {
        await this.db.insert(setupSessions).values({
          integrationId: "github",
          tenantId: bootstrapTenantId,
          state,
          metadata: {
            ownerType,
            ownerName,
            bootstrap: resolvedTenantId == null,
          },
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

      // Build the correct create URL based on account type
      let createUrl: string;
      if (ownerType === "org" && ownerName) {
        createUrl = `https://github.com/organizations/${encodeURIComponent(ownerName)}/settings/apps/new?state=${state}`;
      } else {
        createUrl = `https://github.com/settings/apps/new?state=${state}`;
      }

      return reply.send({
        manifest,
        state,
        createUrl,
      });
    });

    // GET /api/admin/integrations/github/callback — exchange code for credentials
    app.get("/api/admin/integrations/github/callback", async (request, reply) => {
      const { code, state } = request.query as { code?: string; state?: string };
      const log = logger.child({ integration: "github", flow: "manifest-callback" });

      if (!code || !state) {
        return reply.status(400).send({ error: "Missing code or state parameter" });
      }

      const [session] = await this.db
        .select()
        .from(setupSessions)
        .where(eq(setupSessions.state, state))
        .limit(1);

      if (!session || session.integrationId !== "github") {
        return reply.status(400).send({ error: "Invalid or expired setup state" });
      }

      if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));
        return reply.status(400).send({ error: "Invalid or expired setup state" });
      }

      requireAdminActor(request);
      const sessionMetadata = (
        session.metadata as { ownerType?: string; ownerName?: string; bootstrap?: boolean } | null
      ) ?? null;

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
          return reply.redirect(`/admin/?setup=github&status=error`);
        }

        const appData = (await response.json()) as {
          id: number;
          slug: string;
          pem: string;
          webhook_secret: string;
          client_id: string;
          client_secret: string;
          owner: { login: string; type: string };
        };

        const credentials: Record<string, string> = {
          appId: String(appData.id),
          appSlug: appData.slug,
          privateKey: appData.pem,
          webhookSecret: appData.webhook_secret,
          clientId: appData.client_id,
          clientSecret: appData.client_secret,
          ownerLogin: appData.owner.login,
          ownerType: appData.owner.type, // "User" or "Organization"
        };

        const sessionTenantId = sessionMetadata?.bootstrap
          ? appData.owner.login
          : await resolveAuthorizedTenantId(request, this.db, session.tenantId);

        if (
          sessionMetadata?.ownerName
          && appData.owner.login
          && sessionMetadata.ownerName.toLowerCase() !== appData.owner.login.toLowerCase()
        ) {
          log.error(
            { expectedOwner: sessionMetadata.ownerName, actualOwner: appData.owner.login },
            "GitHub manifest callback owner mismatch",
          );
          return reply.redirect(`/admin/?setup=github&status=error`);
        }

        // Store credentials
        if (this.credentialResolver) {
          await this.credentialResolver.store("github", sessionTenantId, credentials);
        }

        // Create or reactivate tenant
        try {
          const [existing] = await this.db
            .select({ id: tenants.id, status: tenants.status })
            .from(tenants)
            .where(eq(tenants.tenantId, sessionTenantId))
            .limit(1);

          if (existing) {
            // Reactivate if it was inactive/suspended
            await this.db
              .update(tenants)
              .set({
                status: "active",
                githubOrg: appData.owner.login,
                updatedAt: new Date(),
              })
              .where(eq(tenants.tenantId, sessionTenantId));
            log.info({ tenantId: sessionTenantId }, "Tenant reactivated via GitHub manifest flow");
          } else {
            await this.db.insert(tenants).values({
              tenantId: sessionTenantId,
              githubOrg: appData.owner.login,
              status: "active",
            });
            log.info({ tenantId: sessionTenantId }, "Tenant created via GitHub manifest flow");
          }
        } catch (tenantErr) {
          // Non-fatal — unique constraint race
          log.warn({ error: tenantErr, tenantId: sessionTenantId }, "Tenant upsert failed (may already exist)");
        }

        log.info(
          { appId: appData.id, slug: appData.slug, tenantId: sessionTenantId },
          "GitHub App created via manifest flow",
        );

        await this.db.delete(setupSessions).where(eq(setupSessions.state, state));

        // Redirect to admin UI with app slug so the UI can show installation step
        const params = new URLSearchParams({
          setup: "github",
          status: "app_created",
          appSlug: appData.slug,
          tenant: sessionTenantId,
        });
        return reply.redirect(`/admin/?${params.toString()}`);
      } catch (err) {
        log.error({ error: err }, "GitHub manifest callback error");
        return reply.redirect(`/admin/?setup=github&status=error`);
      }
    });

    // GET /api/admin/integrations/github/installation-status — check if app is installed
    app.get("/api/admin/integrations/github/installation-status", async (request, reply) => {
      const query = request.query as Record<string, string>;
      const tenantId = await resolveAuthorizedTenantIdOrNull(request, this.db, query?.tenantId ?? null);
      if (!tenantId) {
        return { installed: false, tenantId: null, message: "No tenant configured yet" };
      }

      const [tenant] = await this.db
        .select({
          installationId: tenants.githubInstallationId,
          status: tenants.status,
        })
        .from(tenants)
        .where(eq(tenants.tenantId, tenantId))
        .limit(1);

      if (!tenant) {
        return { installed: false, tenantId, message: "Tenant not found" };
      }

      let installationId = tenant.installationId ?? null;
      if (!installationId) {
        installationId = await this.reconcileInstallationId(tenantId);
      }

      // Also retrieve appSlug from stored credentials
      let appSlug: string | null = null;
      if (this.credentialResolver) {
        try {
          const creds = await this.credentialResolver.resolve("github", tenantId);
          appSlug = creds.appSlug ?? null;
        } catch {
          // Ignore
        }
      }

      return {
        installed: !!installationId,
        installationId,
        tenantId,
        tenantStatus: tenant.status,
        appSlug,
      };
    });
  }

  /**
   * Disconnect: deactivate the tenant but KEEP credentials.
   *
   * GitHub App credentials (private key, webhook secret) are generated once
   * during the manifest flow and cannot be recovered. Deleting them would
   * force the user to create a new GitHub App. Instead we just deactivate,
   * allowing a quick reconnect later.
   */
  async disconnect(tenantId: string): Promise<void> {
    // Set tenant to inactive (credentials are preserved for reconnection)
    try {
      await this.db
        .update(tenants)
        .set({ status: "inactive", updatedAt: new Date() })
        .where(eq(tenants.tenantId, tenantId));
    } catch {
      // Tenant may not exist — that's fine
    }
  }

  /** Reconnect: reactivate the tenant (credentials are already stored). */
  async reconnect(tenantId: string): Promise<void> {
    await this.db
      .update(tenants)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(tenants.tenantId, tenantId));
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("github", tenantId)
      : {};

    const appId = creds.appId ?? this.config.GITHUB_APP_ID;
    let privateKey: string | undefined = creds.privateKey;

    if (!privateKey) {
      const privateKeyPath = creds.privateKeyPath ?? this.config.GITHUB_APP_PRIVATE_KEY_PATH;
      if (privateKeyPath) {
        try {
          privateKey = await readFile(privateKeyPath, "utf-8");
        } catch {
          privateKey = undefined;
        }
      }
    }

    if (!appId) {
      return {
        healthy: false,
        message: "GitHub App not configured",
        checkedAt: new Date().toISOString(),
      };
    }

    if (!privateKey) {
      return {
        healthy: false,
        message: "GitHub App private key is missing",
        details: { appId },
        checkedAt: new Date().toISOString(),
      };
    }

    // Check if app is installed (has installation ID)
    let installationId: number | null = null;
    try {
      const [tenant] = await this.db
        .select({ installationId: tenants.githubInstallationId })
        .from(tenants)
        .where(eq(tenants.tenantId, tenantId))
        .limit(1);
      installationId = tenant?.installationId ?? null;
    } catch {
      // Ignore DB errors
    }

    if (!installationId) {
      installationId = await this.reconcileInstallationId(tenantId);
    }

    try {
      const { createAppAuth } = await import("@octokit/auth-app");
      const auth = createAppAuth({
        appId,
        privateKey,
      });
      const appAuth = await auth({ type: "app" });
      const response = await fetch(`https://api.github.com/app`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${appAuth.token}`,
          "User-Agent": "ticket-to-pr",
        },
      });

      if (!response.ok) {
        return {
          healthy: false,
          message: `GitHub app auth failed: API returned ${response.status}`,
          details: { appId, apiStatus: response.status, installationId },
          checkedAt: new Date().toISOString(),
        };
      }

      const message = installationId
        ? `GitHub App ID ${appId} configured and installed (installation ${installationId})`
        : `GitHub App ID ${appId} configured and authenticated (not yet installed)`;

      return {
        healthy: true,
        message,
        details: { appId, apiStatus: response.status, installationId },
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
