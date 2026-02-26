import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import type { IntegrationId } from "../integrations/types.js";
import { tenants } from "../db/schema.js";
import { logger } from "../shared/logger.js";

export function registerAdminRoutes(
  app: FastifyInstance,
  config: Config,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
  db: NodePgDatabase<any>,
): void {
  const defaultTenantId = "default";

  // GET /api/admin/integrations — list all integrations with status
  app.get("/api/admin/integrations", async (request) => {
    const tenantId =
      (request.query as Record<string, string>)?.tenantId ?? defaultTenantId;
    return registry.getAllStatuses(tenantId, credentialResolver);
  });

  // GET /api/admin/integrations/:id — single integration status
  app.get("/api/admin/integrations/:id", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const tenantId =
      (request.query as Record<string, string>)?.tenantId ?? defaultTenantId;

    const status = await registry.getStatus(id, tenantId, credentialResolver);
    if (!status) {
      return reply.status(404).send({ error: `Unknown integration: ${id}` });
    }
    return status;
  });

  // POST /api/admin/integrations/:id/configure — submit credentials directly
  app.post("/api/admin/integrations/:id/configure", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const body = request.body as {
      tenantId?: string;
      credentials: Record<string, string>;
    };
    const tenantId = body?.tenantId ?? defaultTenantId;
    const credentials = body?.credentials;

    if (!credentials || Object.keys(credentials).length === 0) {
      return reply.status(400).send({ error: "credentials object is required" });
    }

    const provider = registry.get(id);
    if (!provider) {
      return reply.status(404).send({ error: `Unknown integration: ${id}` });
    }

    // Validate credentials if the provider supports it
    if (provider.validateCredentials) {
      try {
        const validation = await provider.validateCredentials(credentials);
        if (!validation.valid) {
          return reply.status(400).send({
            error: "Invalid credentials",
            details: validation.error,
          });
        }
      } catch (err) {
        logger.error({ integration: id, error: err }, "Credential validation threw");
        return reply.status(400).send({
          error: "Credential validation failed",
          details: err instanceof Error ? err.message : "Unknown error",
        });
      }
    }

    // Store credentials
    try {
      await credentialResolver.store(id, tenantId, credentials);
    } catch (err) {
      logger.error({ integration: id, error: err }, "Failed to store credentials");
      return reply.status(500).send({
        error: "Failed to store credentials",
        details: err instanceof Error ? err.message : "Database error",
      });
    }

    // Run setup automation if available
    let automation = null;
    if (provider.performSetupAutomation) {
      const baseUrl = config.SERVICE_BASE_URL ?? `http://localhost:${config.PORT}`;
      try {
        automation = await provider.performSetupAutomation(
          tenantId,
          credentials,
          baseUrl,
        );

        // If automation returned additional credentials, merge and re-store
        if (automation.credentials) {
          const merged = { ...credentials, ...automation.credentials };
          await credentialResolver.store(id, tenantId, merged);
        }
      } catch (err) {
        logger.error({ integration: id, error: err }, "Setup automation failed");
        automation = {
          success: false,
          message: err instanceof Error ? err.message : "Automation failed",
        };
      }
    }

    return {
      success: true,
      automation,
    };
  });

  // POST /api/admin/integrations/:id/oauth/start — begin OAuth flow
  app.post("/api/admin/integrations/:id/oauth/start", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const body = request.body as { tenantId?: string } | undefined;
    const tenantId = body?.tenantId ?? defaultTenantId;

    const provider = registry.get(id);
    if (!provider) {
      return reply.status(404).send({ error: `Unknown integration: ${id}` });
    }

    if (!provider.getOAuthUrl) {
      return reply.status(400).send({
        error: `Integration ${id} does not support OAuth`,
      });
    }

    const baseUrl = config.SERVICE_BASE_URL ?? `http://localhost:${config.PORT}`;
    const redirectUri = `${baseUrl}/api/admin/integrations/${id}/oauth/callback`;
    const authUrl = await provider.getOAuthUrl(tenantId, redirectUri);

    if (!authUrl) {
      return reply.status(400).send({
        error: "OAuth not available — missing client credentials",
      });
    }

    return { authUrl };
  });

  // GET /api/admin/integrations/:id/oauth/callback — OAuth redirect handler
  app.get("/api/admin/integrations/:id/oauth/callback", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const { code, state } = request.query as {
      code?: string;
      state?: string;
    };

    const provider = registry.get(id);
    if (!provider?.handleOAuthCallback) {
      return reply.status(400).send({ error: "OAuth not supported" });
    }

    if (!code || !state) {
      return reply.status(400).send({ error: "Missing code or state" });
    }

    try {
      const tenantId = defaultTenantId; // TODO: resolve from state
      const credentials = await provider.handleOAuthCallback(
        tenantId,
        code,
        state,
      );

      if (Object.keys(credentials).length > 0) {
        await credentialResolver.store(id, tenantId, credentials);
      }

      return reply.redirect(`/admin/?setup=${id}&status=success`);
    } catch (err) {
      logger.error({ integration: id, error: err }, "OAuth callback failed");
      return reply.redirect(`/admin/?setup=${id}&status=error`);
    }
  });

  // POST /api/admin/integrations/:id/health — run health check
  app.post("/api/admin/integrations/:id/health", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const tenantId =
      (request.body as Record<string, string>)?.tenantId ?? defaultTenantId;

    const result = await registry.runHealthCheck(id, tenantId);
    return result;
  });

  // POST /api/admin/integrations/:id/disconnect — tear down integration
  app.post("/api/admin/integrations/:id/disconnect", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const tenantId =
      (request.body as Record<string, string>)?.tenantId ?? defaultTenantId;

    const provider = registry.get(id);
    if (!provider) {
      return reply.status(404).send({ error: `Unknown integration: ${id}` });
    }

    if (provider.disconnect) {
      await provider.disconnect(tenantId);
    } else {
      // Default: just delete credentials
      await credentialResolver.delete(id, tenantId);
    }

    return { success: true, message: `${id} disconnected` };
  });

  // GET /api/admin/coding-agent — get active coding agent for tenant
  app.get("/api/admin/coding-agent", async (request) => {
    const tenantId =
      (request.query as Record<string, string>)?.tenantId ?? defaultTenantId;

    const [tenant] = await db
      .select({ activeCodingAgent: tenants.activeCodingAgent })
      .from(tenants)
      .where(eq(tenants.tenantId, tenantId))
      .limit(1);

    return { activeCodingAgent: tenant?.activeCodingAgent ?? null };
  });

  // POST /api/admin/coding-agent — set active coding agent for tenant
  app.post("/api/admin/coding-agent", async (request, reply) => {
    const body = request.body as { tenantId?: string; agentId?: string };
    const tenantId = body?.tenantId ?? defaultTenantId;
    const agentId = body?.agentId;

    if (!agentId) {
      return reply.status(400).send({ error: "agentId is required" });
    }

    const validAgents: IntegrationId[] = ["codex", "claude_code", "opencode"];
    if (!validAgents.includes(agentId as IntegrationId)) {
      return reply.status(400).send({ error: `Invalid agent: ${agentId}. Must be one of: ${validAgents.join(", ")}` });
    }

    // Verify credentials exist for the chosen agent
    const hasCreds = await credentialResolver.hasCredentials(agentId as IntegrationId, tenantId);
    if (!hasCreds) {
      return reply.status(400).send({
        error: `No credentials configured for ${agentId}. Configure the agent first.`,
      });
    }

    // Update the tenant row
    const result = await db
      .update(tenants)
      .set({ activeCodingAgent: agentId, updatedAt: new Date() })
      .where(eq(tenants.tenantId, tenantId));

    return { success: true, activeCodingAgent: agentId };
  });
}
