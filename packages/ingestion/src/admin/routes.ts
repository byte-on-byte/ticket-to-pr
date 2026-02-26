import { eq, desc } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import type { IntegrationId } from "../integrations/types.js";
import { tenants, environmentConfigs, agentSessions } from "../db/schema.js";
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

  // --- Environment Config CRUD ---

  // GET /api/admin/environments — list environment configs for tenant
  app.get("/api/admin/environments", async (request) => {
    const tenantId =
      (request.query as Record<string, string>)?.tenantId ?? defaultTenantId;

    const configs = await db
      .select()
      .from(environmentConfigs)
      .where(eq(environmentConfigs.tenantId, tenantId));

    return configs;
  });

  // POST /api/admin/environments — create environment config
  app.post("/api/admin/environments", async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      backend: string;
      name: string;
      config?: Record<string, unknown>;
      capabilities?: string[];
      isDefault?: boolean;
    };
    const tenantId = body?.tenantId ?? defaultTenantId;

    if (!body?.backend || !body?.name) {
      return reply.status(400).send({ error: "backend and name are required" });
    }

    const validBackends = ["local", "docker", "ssh", "e2b"];
    if (!validBackends.includes(body.backend)) {
      return reply.status(400).send({
        error: `Invalid backend: ${body.backend}. Must be one of: ${validBackends.join(", ")}`,
      });
    }

    // Backend-specific validation
    const cfg = body.config ?? {};
    if (body.backend === "ssh" && !cfg.host) {
      return reply.status(400).send({ error: "SSH backend requires config.host" });
    }
    if (body.backend === "e2b" && !cfg.api_key) {
      return reply.status(400).send({ error: "E2B backend requires config.api_key" });
    }

    // If this is marked as default, unset previous default
    if (body.isDefault) {
      const existing = await db
        .select()
        .from(environmentConfigs)
        .where(eq(environmentConfigs.tenantId, tenantId));

      for (const cfg of existing) {
        if (cfg.isDefault) {
          await db
            .update(environmentConfigs)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(environmentConfigs.id, cfg.id));
        }
      }
    }

    const [inserted] = await db.insert(environmentConfigs).values({
      tenantId,
      backend: body.backend,
      name: body.name,
      config: body.config ?? {},
      capabilities: body.capabilities ?? [],
      isDefault: body.isDefault ?? false,
    }).returning();

    return inserted;
  });

  // PUT /api/admin/environments/:id — update environment config
  app.put("/api/admin/environments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      config?: Record<string, unknown>;
      capabilities?: string[];
      isDefault?: boolean;
    };

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body?.name !== undefined) updates.name = body.name;
    if (body?.config !== undefined) updates.config = body.config;
    if (body?.capabilities !== undefined) updates.capabilities = body.capabilities;
    if (body?.isDefault !== undefined) updates.isDefault = body.isDefault;

    const [updated] = await db
      .update(environmentConfigs)
      .set(updates)
      .where(eq(environmentConfigs.id, id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    return updated;
  });

  // DELETE /api/admin/environments/:id — delete environment config
  app.delete("/api/admin/environments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };

    const [deleted] = await db
      .delete(environmentConfigs)
      .where(eq(environmentConfigs.id, id))
      .returning();

    if (!deleted) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    return { success: true };
  });

  // POST /api/admin/environments/:id/test — test environment connectivity
  app.post("/api/admin/environments/:id/test", async (request, reply) => {
    const { id } = request.params as { id: string };

    const [env] = await db
      .select()
      .from(environmentConfigs)
      .where(eq(environmentConfigs.id, id))
      .limit(1);

    if (!env) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    const cfg = (env.config ?? {}) as Record<string, unknown>;

    switch (env.backend) {
      case "local":
        return { ok: true, message: "Local environment is always available" };

      case "docker": {
        try {
          const { execFile } = await import("node:child_process");
          const { promisify } = await import("node:util");
          const execFileAsync = promisify(execFile);
          await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 10000 });
          return { ok: true, message: "Docker daemon is running" };
        } catch (err) {
          return { ok: false, message: `Docker not available: ${err instanceof Error ? err.message : "unknown error"}` };
        }
      }

      case "ssh": {
        if (!cfg.host) {
          return { ok: false, message: "No host configured" };
        }
        try {
          const { execFile } = await import("node:child_process");
          const { promisify } = await import("node:util");
          const execFileAsync = promisify(execFile);
          const port = String(cfg.port || 22);
          const user = String(cfg.username || "ubuntu");
          const args = [
            "-o", "ConnectTimeout=5",
            "-o", "StrictHostKeyChecking=no",
            "-o", "BatchMode=yes",
            "-p", port,
            `${user}@${cfg.host}`,
            "echo ok",
          ];
          if (cfg.private_key) {
            // Write temporary key file
            const { writeFile, unlink } = await import("node:fs/promises");
            const { tmpdir } = await import("node:os");
            const { join } = await import("node:path");
            const keyPath = join(tmpdir(), `ttp-test-key-${Date.now()}`);
            await writeFile(keyPath, String(cfg.private_key), { mode: 0o600 });
            args.unshift("-i", keyPath);
            try {
              const { stdout } = await execFileAsync("ssh", args, { timeout: 15000 });
              return { ok: stdout.trim().includes("ok"), message: "SSH connection successful" };
            } finally {
              await unlink(keyPath).catch(() => {});
            }
          }
          const { stdout } = await execFileAsync("ssh", args, { timeout: 15000 });
          return { ok: stdout.trim().includes("ok"), message: "SSH connection successful" };
        } catch (err) {
          return { ok: false, message: `SSH connection failed: ${err instanceof Error ? err.message : "unknown error"}` };
        }
      }

      case "e2b": {
        if (!cfg.api_key) {
          return { ok: false, message: "No API key configured" };
        }
        try {
          const res = await fetch("https://api.e2b.dev/sandboxes", {
            method: "GET",
            headers: { "X-API-Key": String(cfg.api_key) },
          });
          if (res.ok || res.status === 200) {
            return { ok: true, message: "E2B API key is valid" };
          }
          return { ok: false, message: `E2B API returned ${res.status}` };
        } catch (err) {
          return { ok: false, message: `E2B API unreachable: ${err instanceof Error ? err.message : "unknown error"}` };
        }
      }

      default:
        return { ok: false, message: `Unknown backend: ${env.backend}` };
    }
  });

  // --- Agent Sessions ---

  // GET /api/admin/sessions — list recent agent sessions
  app.get("/api/admin/sessions", async (request) => {
    const query = request.query as Record<string, string>;
    const tenantId = query?.tenantId ?? defaultTenantId;
    const limit = Math.min(parseInt(query?.limit ?? "50", 10), 100);
    const offset = parseInt(query?.offset ?? "0", 10);

    const sessions = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.tenantId, tenantId))
      .orderBy(desc(agentSessions.createdAt))
      .limit(limit)
      .offset(offset);

    return sessions;
  });

  // GET /api/admin/sessions/:id — session detail
  app.get("/api/admin/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };

    const [session] = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, id))
      .limit(1);

    if (!session) {
      return reply.status(404).send({ error: "Session not found" });
    }

    return session;
  });

  // POST /api/admin/sessions/:id/cancel — cancel running session
  app.post("/api/admin/sessions/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };

    const [session] = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, id))
      .limit(1);

    if (!session) {
      return reply.status(404).send({ error: "Session not found" });
    }

    if (session.status === "completed" || session.status === "failed") {
      return reply.status(400).send({ error: "Session already finished" });
    }

    await db
      .update(agentSessions)
      .set({
        status: "failed",
        error: "Cancelled by admin",
        completedAt: new Date(),
      })
      .where(eq(agentSessions.id, id));

    return { success: true, message: "Session cancelled" };
  });
}
