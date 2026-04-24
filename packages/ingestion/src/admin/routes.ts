import { readFile } from "node:fs/promises";
import { eq, desc, sql, inArray, and } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import Redis from "ioredis";
import type { Config } from "../config.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import {
  isCredentialStoreUnavailableError,
  isStoredCredentialsError,
  type CredentialResolver,
} from "../services/credential-resolver.js";
import type { IntegrationId } from "../integrations/types.js";
import { enqueueRepoSync } from "../queue/repo-sync-producer.js";
import { tenants, environmentConfigs, agentSessions, tickets, agentRuns, repoProfiles, tenantRuntimeProfiles, auditEvents } from "../db/schema.js";
import { logger } from "../shared/logger.js";
import {
  createProfile,
  listProfiles,
  updateProfile,
} from "./runtime-profile-service.js";
import {
  assertRuntimeBundlesExist,
  createRuntimeSkill,
  ensureManagedRuntimeBundlesInstalled,
  getRuntimeCatalog,
  installRuntimeBundle,
} from "./runtime-bundle-service.js";
import { installRuntimeMcpServer, searchRuntimeMcpRegistry } from "./runtime-mcp-service.js";
import { projectRunDetail } from "./run-projections.js";
import { workflowArtifacts, workflowEvents } from "../db/schema.js";
import {
  EnvironmentSecretsService,
  mergeEnvironmentConfig,
  redactEnvironmentConfigRecord,
  splitEnvironmentConfig,
} from "../services/environment-secrets.js";
import {
  listAccessibleTenantIds,
  requireAdminActor,
  resolveAuthorizedTenantId,
  resolveAuthorizedTenantIdOrNull,
} from "./security.js";

const ADMIN_BOOTSTRAP_TENANT_ID = "__bootstrap__";

type RedisLike = {
  lrange?: (key: string, start: number, stop: number) => Promise<string[]>;
  subscribe: (channel: string) => Promise<unknown>;
  on: (event: "message", handler: (channel: string, message: string) => void) => unknown;
  unsubscribe: () => Promise<unknown>;
  quit: () => Promise<unknown>;
};

function sendCredentialResolutionFailure(reply: FastifyReply, error: unknown) {
  if (isStoredCredentialsError(error)) {
    return reply.status(409).send({
      error: error.message,
      code: "stored_credentials_unreadable",
    });
  }

  if (isCredentialStoreUnavailableError(error)) {
    return reply.status(503).send({
      error: error.message,
      code: "credential_store_unavailable",
    });
  }

  if (!isStoredCredentialsError(error) && !isCredentialStoreUnavailableError(error)) {
    throw error;
  }
}

function getMessageIdentity(message: string): string {
  try {
    const parsed = JSON.parse(message) as { seq?: number; sequence?: number };
    if (parsed.seq !== undefined) return `seq:${parsed.seq}`;
    if (parsed.sequence !== undefined) return `sequence:${parsed.sequence}`;
  } catch {
    // Fall back to raw payload identity when message is not valid JSON.
  }
  return message;
}

function isDoneMessage(message: string): boolean {
  try {
    const parsed = JSON.parse(message) as { type?: string };
    return parsed.type === "done";
  } catch {
    return false;
  }
}

async function streamSseWithReplay(params: {
  raw: NodeJS.WritableStream & { end: () => void };
  sub: RedisLike;
  reader: RedisLike;
  listKey: string;
  channel: string;
  cleanup: () => void;
  isClosed: () => boolean;
  shouldCloseAfterReplay: () => Promise<boolean>;
}) {
  const {
    raw,
    sub,
    reader,
    listKey,
    channel,
    cleanup,
    isClosed,
    shouldCloseAfterReplay,
  } = params;

  let replaying = true;
  let sawDone = false;
  const bufferedLive: string[] = [];
  const seen = new Set<string>();

  const writeMessage = (message: string, { closeOnDone }: { closeOnDone: boolean }) => {
    if (isClosed()) return;
    const identity = getMessageIdentity(message);
    if (seen.has(identity)) return;
    seen.add(identity);
    raw.write(`data: ${message}\n\n`);
    if (isDoneMessage(message)) {
      sawDone = true;
      if (closeOnDone) {
        raw.end();
        cleanup();
      }
    }
  };

  sub.on("message", (_messageChannel: string, message: string) => {
    if (isClosed()) return;
    if (replaying) {
      bufferedLive.push(message);
      return;
    }
    writeMessage(message, { closeOnDone: true });
  });

  await sub.subscribe(channel);

  const history = await reader.lrange?.(listKey, 0, -1) ?? [];
  for (const entry of history) {
    if (isClosed()) return;
    writeMessage(entry, { closeOnDone: false });
  }

  replaying = false;
  for (const message of bufferedLive) {
    if (isClosed()) return;
    writeMessage(message, { closeOnDone: true });
  }

  if (isClosed()) return;

  if (await shouldCloseAfterReplay()) {
    if (!sawDone) {
      raw.write(`data: ${JSON.stringify({ type: "done", seq: -1 })}\n\n`);
    }
    raw.end();
    cleanup();
  }
}

export function registerAdminRoutes(
  app: FastifyInstance,
  config: Config,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
  db: NodePgDatabase<any>,
  repoSyncQueue?: { add: (...args: any[]) => Promise<any> },
): void {
  const environmentSecrets = new EnvironmentSecretsService(config);

  function getRequestedTenantIdFromQuery(request: { query?: unknown }): string | null {
    return ((request.query as Record<string, string> | undefined)?.tenantId ?? "").trim() || null;
  }

  function getRequestedTenantIdFromBody(body?: { tenantId?: string } | Record<string, unknown>): string | null {
    return (typeof body?.tenantId === "string" ? body.tenantId.trim() : "") || null;
  }

  async function resolveTenantIdFromQuery(request: { query?: unknown; adminActor?: unknown }): Promise<string> {
    return resolveAuthorizedTenantId(request as any, db, getRequestedTenantIdFromQuery(request));
  }

  async function resolveOptionalTenantIdFromQuery(
    request: { query?: unknown; adminActor?: unknown },
  ): Promise<string | null> {
    return resolveAuthorizedTenantIdOrNull(request as any, db, getRequestedTenantIdFromQuery(request));
  }

  async function resolveTenantIdFromBody(
    request: { adminActor?: unknown },
    body?: { tenantId?: string } | Record<string, unknown>,
  ): Promise<string> {
    return resolveAuthorizedTenantId(request as any, db, getRequestedTenantIdFromBody(body));
  }

  async function assertTenantAccess(
    request: { adminActor?: unknown },
    tenantId: string,
  ): Promise<string> {
    return resolveAuthorizedTenantId(request as any, db, tenantId);
  }

  async function getAccessibleTenantIdsForRequest(request: { adminActor?: unknown }): Promise<string[]> {
    return listAccessibleTenantIds(db, requireAdminActor(request as any));
  }

  function normalizeAuditActorUserId(actorId: string): string | null {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actorId)
      ? actorId
      : null;
  }

  async function recordAuditEvent(
    request: { adminActor?: unknown },
    event: {
      tenantId?: string | null;
      action: string;
      resourceType: string;
      resourceId?: string | null;
      outcome?: "success" | "failure";
      metadata?: Record<string, unknown>;
    },
  ) {
    const actor = requireAdminActor(request as any);
    try {
      await db.insert(auditEvents).values({
        actorUserId: normalizeAuditActorUserId(actor.id),
        actorEmail: actor.email,
        tenantId: event.tenantId ?? null,
        action: event.action,
        resourceType: event.resourceType,
        resourceId: event.resourceId ?? null,
        outcome: event.outcome ?? "success",
        metadata: event.metadata ?? {},
      });
    } catch (error) {
      logger.warn({ error, action: event.action, resourceType: event.resourceType }, "Failed to record admin audit event");
    }
  }

  function sanitizeEnvironmentRecord(row: typeof environmentConfigs.$inferSelect) {
    let secrets: Record<string, unknown> = {};
    try {
      secrets = environmentSecrets.decryptSecrets(row.encryptedSecrets ?? null);
    } catch (error) {
      logger.warn({ environmentConfigId: row.id, error }, "Failed to decrypt environment secrets for admin response");
    }

    return redactEnvironmentConfigRecord({
      ...row,
      config: (row.config ?? {}) as Record<string, unknown>,
    }, secrets);
  }

  // GET /api/admin/config — public config for the admin UI
  app.get("/api/admin/config", async (request) => {
    const actor = requireAdminActor(request);
    const accessibleTenantIds = await getAccessibleTenantIdsForRequest(request);
    const selectedTenantId = await resolveOptionalTenantIdFromQuery(request);
    return {
      serviceBaseUrl: config.SERVICE_BASE_URL ?? `http://localhost:${config.PORT}`,
      featureFlags: {
        phase1RuntimeV2: config.ENABLE_PHASE1_RUNTIME_V2,
        codexOnlyOnboardingV1: config.ENABLE_CODEX_ONLY_ONBOARDING_V1,
      },
      actor: {
        email: actor.email,
        displayName: actor.displayName,
        isPlatformAdmin: actor.isPlatformAdmin,
      },
      tenantScope: {
        selectedTenantId,
        accessibleTenantIds,
      },
    };
  });

  // GET /api/admin/setup-progress — tracks onboarding completion
  app.get("/api/admin/setup-progress", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    const statuses = await registry.getAllStatuses(tenantId ?? ADMIN_BOOTSTRAP_TENANT_ID, credentialResolver);
    const runtimeProfiles = config.ENABLE_PHASE1_RUNTIME_V2
      && tenantId
      ? await db
          .select({
            id: tenantRuntimeProfiles.id,
            isDefault: tenantRuntimeProfiles.isDefault,
            isActive: tenantRuntimeProfiles.isActive,
          })
          .from(tenantRuntimeProfiles)
          .where(eq(tenantRuntimeProfiles.tenantId, tenantId))
          .limit(100)
      : [];

    // Step 1: GitHub App connected
    const github = statuses.find((s) => s.id === "github");
    const githubDone = !!github && github.status !== "not_configured";

    const runtimeProfileDone = !config.ENABLE_PHASE1_RUNTIME_V2
      || runtimeProfiles.some((profile) => profile.isActive && profile.isDefault);

    // Step 2: At least one coding agent configured
    const agents = statuses.filter((s) => s.manifest.category === "coding_agent");
    const agentDone = agents.some((s) => s.status !== "not_configured");

    // Step 3: At least one webhook source configured (excluding GitHub which is the PR target)
    const webhookSources = statuses.filter(
      (s) => (s.manifest.category === "source" || !s.manifest.category) && s.id !== "github",
    );
    const webhookDone = webhookSources.some((s) => s.status !== "not_configured");

    const steps = [
      { key: "github", label: "Connect GitHub App", done: githubDone, tab: "github" },
      ...(config.ENABLE_PHASE1_RUNTIME_V2
        ? [{ key: "runtime", label: "Choose Codex skills & MCPs", done: runtimeProfileDone, tab: "agents" }]
        : []),
      { key: "agent", label: "Configure a coding agent", done: agentDone, tab: "agents" },
      { key: "webhook", label: "Connect a ticket source", done: webhookDone, tab: "webhooks" },
    ];

    const completed = steps.filter((s) => s.done).length;

    return { steps, completed, total: steps.length };
  });

  // GET /api/admin/integrations — list all integrations with status
  app.get("/api/admin/integrations", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    return registry.getAllStatuses(tenantId ?? ADMIN_BOOTSTRAP_TENANT_ID, credentialResolver);
  });

  // GET /api/admin/integrations/:id — single integration status
  app.get("/api/admin/integrations/:id", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const tenantId = await resolveOptionalTenantIdFromQuery(request);

    const status = await registry.getStatus(id, tenantId ?? ADMIN_BOOTSTRAP_TENANT_ID, credentialResolver);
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
    const tenantId = await resolveTenantIdFromBody(request, body);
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

    // Invalidate stale health cache and run a fresh check
    registry.invalidateHealthCache(id, tenantId);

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

    // Run fresh health check so the UI reflects the new status immediately
    const healthResult = await registry.runHealthCheck(id, tenantId);

    return {
      success: true,
      automation,
      healthCheck: healthResult,
    };
  });

  // POST /api/admin/integrations/:id/oauth/start — begin OAuth flow
  app.post("/api/admin/integrations/:id/oauth/start", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const body = request.body as { tenantId?: string } | undefined;
    const tenantId = await resolveTenantIdFromBody(request, body);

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
      const tenantId = await resolveTenantIdFromQuery(request);
      const credentials = await provider.handleOAuthCallback(
        tenantId,
        code,
        state,
      );

      if (Object.keys(credentials).length > 0) {
        await credentialResolver.store(id, tenantId, credentials);
        registry.invalidateHealthCache(id, tenantId);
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
    const tenantId = await resolveTenantIdFromBody(request, request.body as Record<string, string> | undefined);

    const result = await registry.runHealthCheck(id, tenantId);
    return result;
  });

  // POST /api/admin/integrations/:id/refresh-token — manually refresh OAuth tokens
  app.post("/api/admin/integrations/:id/refresh-token", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const body = request.body as { tenantId?: string } | undefined;
    const tenantId = await resolveTenantIdFromBody(request, body);

    // Load current credentials
    let creds: Record<string, string>;
    try {
      creds = await credentialResolver.resolve(id, tenantId);
    } catch (err) {
      return sendCredentialResolutionFailure(reply, err);
    }
    if (!creds || Object.keys(creds).length === 0) {
      return reply.status(404).send({ error: "No credentials found" });
    }
    if (creds.authMethod !== "oauth") {
      return reply.status(400).send({ error: "Integration is not using OAuth auth" });
    }
    if (!creds.refreshToken) {
      return reply.status(400).send({ error: "No refresh token available" });
    }

    try {
      const tokenUrl = "https://console.anthropic.com/v1/oauth/token";
      const clientId = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
      const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: creds.refreshToken,
          client_id: clientId,
        }),
      });

      if (!response.ok) {
        const text = await response.text();
        return reply.status(502).send({
          error: "Token refresh failed",
          details: `Anthropic returned ${response.status}: ${text.slice(0, 200)}`,
        });
      }

      const tokenData = (await response.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };

      const updated: Record<string, string> = {
        ...creds,
        accessToken: tokenData.access_token ?? creds.accessToken,
        refreshToken: tokenData.refresh_token ?? creds.refreshToken,
        expiresAt: String(Math.floor(Date.now() / 1000) + (tokenData.expires_in ?? 28800)),
      };

      await credentialResolver.store(id, tenantId, updated);
      registry.invalidateHealthCache(id, tenantId);

      return {
        success: true,
        expiresAt: updated.expiresAt,
        message: "OAuth tokens refreshed successfully",
      };
    } catch (err) {
      logger.error({ integration: id, error: err }, "Token refresh failed");
      return reply.status(500).send({
        error: "Token refresh failed",
        details: err instanceof Error ? err.message : "Unknown error",
      });
    }
  });

  // POST /api/admin/integrations/:id/disconnect — tear down integration
  app.post("/api/admin/integrations/:id/disconnect", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const tenantId = await resolveTenantIdFromBody(request, request.body as Record<string, string> | undefined);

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

    registry.invalidateHealthCache(id, tenantId);

    return { success: true, message: `${id} disconnected` };
  });

  // POST /api/admin/integrations/:id/reconnect — reactivate integration (credentials preserved)
  app.post("/api/admin/integrations/:id/reconnect", async (request, reply) => {
    const { id } = request.params as { id: IntegrationId };
    const tenantId = await resolveTenantIdFromBody(request, request.body as Record<string, string> | undefined);

    const provider = registry.get(id);
    if (!provider) {
      return reply.status(404).send({ error: `Unknown integration: ${id}` });
    }

    // Check that credentials still exist
    let hasCreds: boolean;
    try {
      hasCreds = await credentialResolver.hasCredentials(id, tenantId);
    } catch (err) {
      return sendCredentialResolutionFailure(reply, err);
    }
    if (!hasCreds) {
      return reply.status(400).send({ error: "No stored credentials. Use Connect to set up from scratch." });
    }

    if (provider.reconnect) {
      await provider.reconnect(tenantId);
    }

    // Run a fresh health check to update status
    registry.invalidateHealthCache(id, tenantId);
    const healthResult = await registry.runHealthCheck(id, tenantId);

    return { success: true, message: `${id} reconnected`, healthCheck: healthResult };
  });

  // GET /api/admin/coding-agent — get active coding agent for tenant
  app.get("/api/admin/coding-agent", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    if (!tenantId) {
      return { activeCodingAgent: null };
    }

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
    const tenantId = await resolveTenantIdFromBody(request, body);
    const agentId = body?.agentId;

    if (!agentId) {
      return reply.status(400).send({ error: "agentId is required" });
    }

    const validAgents: IntegrationId[] = ["codex", "claude_code", "opencode"];
    if (!validAgents.includes(agentId as IntegrationId)) {
      return reply.status(400).send({ error: `Invalid agent: ${agentId}. Must be one of: ${validAgents.join(", ")}` });
    }

    // Verify credentials exist for the chosen agent
    let hasCreds: boolean;
    try {
      hasCreds = await credentialResolver.hasCredentials(agentId as IntegrationId, tenantId);
    } catch (err) {
      return sendCredentialResolutionFailure(reply, err);
    }
    if (!hasCreds) {
      return reply.status(400).send({
        error: `No credentials configured for ${agentId}. Configure the agent first.`,
      });
    }

    // Update the tenant row
    await db
      .update(tenants)
      .set({ activeCodingAgent: agentId, updatedAt: new Date() })
      .where(eq(tenants.tenantId, tenantId));

    await recordAuditEvent(request, {
      tenantId,
      action: "coding_agent.updated",
      resourceType: "tenant",
      resourceId: tenantId,
      metadata: { agentId },
    });

    return { success: true, activeCodingAgent: agentId };
  });

  // --- Environment Config CRUD ---

  // GET /api/admin/environments — list environment configs for tenant
  app.get("/api/admin/environments", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    if (!tenantId) {
      return [];
    }

    const configs = await db
      .select()
      .from(environmentConfigs)
      .where(eq(environmentConfigs.tenantId, tenantId));

    return configs.map((row) => sanitizeEnvironmentRecord(row));
  });

  // GET /api/admin/runtime/catalog — list runtime bundles available to the admin UI
  app.get("/api/admin/runtime/catalog", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    return getRuntimeCatalog(db, config, tenantId ?? undefined);
  });

  app.post("/api/admin/runtime/bundles/install", async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      kind?: "skill";
      sourceType?: "openai_curated" | "local_path" | "github_url";
      sourceRef?: string;
    };
    const tenantId = await resolveTenantIdFromBody(request, body);

    if (body?.kind !== "skill") {
      return reply.status(400).send({ error: "kind must be skill" });
    }
    if (!body?.sourceRef?.trim()) {
      return reply.status(400).send({ error: "sourceRef is required" });
    }

    try {
      const installed = await installRuntimeBundle(db, config, {
        tenantId,
        kind: body.kind,
        sourceType: body.sourceType,
        sourceRef: body.sourceRef,
      });
      await recordAuditEvent(request, {
        tenantId,
        action: "runtime_skill.installed",
        resourceType: "runtime_bundle",
        resourceId: installed.slug ?? null,
        metadata: {
          sourceType: body.sourceType ?? "openai_curated",
          sourceRef: body.sourceRef,
        },
      });
      return reply.status(201).send(installed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to install runtime bundle";
      return reply.status(400).send({ error: message });
    }
  });

  app.post("/api/admin/runtime/skills/create", async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      slug?: string;
      displayName?: string;
      description?: string;
      instructions?: string;
    };
    const tenantId = await resolveTenantIdFromBody(request, body);

    try {
      const created = await createRuntimeSkill(db, config, {
        tenantId,
        slug: body?.slug ?? "",
        displayName: body?.displayName,
        description: body?.description ?? "",
        instructions: body?.instructions ?? "",
      });
      await recordAuditEvent(request, {
        tenantId,
        action: "runtime_skill.created",
        resourceType: "runtime_skill",
        resourceId: created.slug ?? null,
        metadata: {
          displayName: created.name ?? body?.displayName ?? null,
        },
      });
      return reply.status(201).send(created);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to create custom skill";
      return reply.status(400).send({ error: message });
    }
  });

  app.post("/api/admin/runtime/mcp/install", async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      sourceType?: "openai_preset" | "custom";
      presetSlug?: string;
      definition?: {
        slug?: string;
        displayName?: string;
        description?: string | null;
        transport?: "http" | "stdio";
        config?: Record<string, unknown>;
        homepageUrl?: string | null;
        metadata?: Record<string, unknown>;
      };
    };
    const tenantId = await resolveTenantIdFromBody(request, body);

    try {
      const installed = await installRuntimeMcpServer(db, config, {
        tenantId,
        sourceType: body?.sourceType ?? "custom",
        presetSlug: body?.presetSlug,
        definition: body?.definition as any,
      });
      await recordAuditEvent(request, {
        tenantId,
        action: "runtime_mcp.installed",
        resourceType: "runtime_mcp",
        resourceId: installed.slug ?? null,
        metadata: {
          sourceType: body?.sourceType ?? "custom",
          presetSlug: body?.presetSlug ?? null,
        },
      });
      return reply.status(201).send(installed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to install MCP server";
      return reply.status(400).send({ error: message });
    }
  });

  app.get("/api/admin/runtime/mcp/search", async (request) => {
    const query = ((request.query as Record<string, string>)?.query ?? "").trim();
    return searchRuntimeMcpRegistry(query);
  });

  // GET /api/admin/runtime/profiles — list runtime profiles for tenant
  app.get("/api/admin/runtime/profiles", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    if (!tenantId) {
      return [];
    }

    return listProfiles(db, tenantId);
  });

  app.post("/api/admin/runtime/profiles", async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      profileKey?: string;
      description?: string | null;
      isDefault?: boolean;
      content?: Record<string, unknown>;
    };
    const tenantId = await resolveTenantIdFromBody(request, body);
    const profileKey = body?.profileKey?.trim();

    if (!profileKey) {
      return reply.status(400).send({ error: "profileKey is required" });
    }
    if (body.content === undefined) {
      return reply.status(400).send({ error: "content is required" });
    }

    try {
      await assertRuntimeBundlesExist(db, config, tenantId, body.content as any);
      await ensureManagedRuntimeBundlesInstalled(db, config, {
        tenantId,
        skillBundles: (body.content as any)?.skillBundles,
        mcpServers: (body.content as any)?.mcpServers,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid runtime profile bundles";
      return reply.status(400).send({ error: message });
    }

    if (body.isDefault) {
      const existingProfiles = await db
        .select()
        .from(tenantRuntimeProfiles)
        .where(eq(tenantRuntimeProfiles.tenantId, tenantId))
        .limit(1000);

      for (const profile of existingProfiles) {
        if (profile.isDefault) {
          await db
            .update(tenantRuntimeProfiles)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(tenantRuntimeProfiles.id, profile.id));
        }
      }
    }

    const inserted = await createProfile(db, {
      tenantId,
      profileKey,
      description: body.description ?? null,
      isDefault: body.isDefault ?? false,
      content: body.content as any,
    });

    await recordAuditEvent(request, {
      tenantId,
      action: "runtime_profile.created",
      resourceType: "runtime_profile",
      resourceId: inserted.id,
      metadata: {
        profileKey,
        isDefault: body.isDefault ?? false,
      },
    });

    return reply.status(201).send(inserted);
  });

  app.put("/api/admin/runtime/profiles/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as {
      tenantId?: string;
      profileKey?: string;
      description?: string | null;
      isDefault?: boolean;
      content?: Record<string, unknown>;
      isActive?: boolean;
    };
    const tenantId = await resolveTenantIdFromBody(request, body);

    const [existing] = await db
      .select()
      .from(tenantRuntimeProfiles)
      .where(
        and(
          eq(tenantRuntimeProfiles.id, id),
          eq(tenantRuntimeProfiles.tenantId, tenantId),
        ),
      )
      .limit(1);

    if (!existing) {
      return reply.status(404).send({ error: "Runtime profile not found" });
    }

    const nextContent = body.content ?? existing.content ?? {};
    const nextProfileKey = body.profileKey === undefined
      ? existing.profileKey
      : body.profileKey.trim();
    const nextDescription = body.description !== undefined ? body.description : existing.description;
    const nextIsDefault = body.isDefault ?? existing.isDefault;
    const nextIsActive = body.isActive ?? existing.isActive;

    if (!nextProfileKey) {
      return reply.status(400).send({ error: "profileKey is required" });
    }

    try {
      await assertRuntimeBundlesExist(db, config, tenantId, nextContent as any);
      await ensureManagedRuntimeBundlesInstalled(db, config, {
        tenantId,
        skillBundles: (nextContent as any)?.skillBundles,
        mcpServers: (nextContent as any)?.mcpServers,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid runtime profile bundles";
      return reply.status(400).send({ error: message });
    }

    if (nextIsDefault) {
      const existingProfiles = await db
        .select()
        .from(tenantRuntimeProfiles)
        .where(eq(tenantRuntimeProfiles.tenantId, tenantId))
        .limit(1000);

      for (const profile of existingProfiles) {
        if (profile.id !== id && profile.isDefault) {
          await db
            .update(tenantRuntimeProfiles)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(eq(tenantRuntimeProfiles.id, profile.id));
        }
      }
    }

    const updated = await updateProfile(db, {
      id,
      tenantId,
      description: nextDescription ?? null,
      isDefault: nextIsDefault,
      content: nextContent as any,
    });

    if (!updated) {
      return reply.status(404).send({ error: "Runtime profile not found" });
    }

    if (nextProfileKey !== updated.profileKey || nextIsActive !== updated.isActive) {
      const [patched] = await db
        .update(tenantRuntimeProfiles)
        .set({
          profileKey: nextProfileKey,
          isActive: nextIsActive,
          updatedAt: new Date(),
        })
        .where(eq(tenantRuntimeProfiles.id, id))
        .returning();

      const result = patched ?? updated;
      await recordAuditEvent(request, {
        tenantId,
        action: "runtime_profile.updated",
        resourceType: "runtime_profile",
        resourceId: id,
        metadata: {
          profileKey: result.profileKey,
          isDefault: result.isDefault,
          isActive: result.isActive,
        },
      });
      return result;
    }

    await recordAuditEvent(request, {
      tenantId,
      action: "runtime_profile.updated",
      resourceType: "runtime_profile",
      resourceId: id,
      metadata: {
        profileKey: updated.profileKey,
        isDefault: updated.isDefault,
        isActive: updated.isActive,
      },
    });
    return updated;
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
    const tenantId = await resolveTenantIdFromBody(request, body);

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

    const { publicConfig, secrets } = splitEnvironmentConfig(body.backend, cfg);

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
      config: publicConfig,
      encryptedSecrets: environmentSecrets.encryptSecrets(secrets),
      capabilities: body.capabilities ?? [],
      isDefault: body.isDefault ?? false,
    }).returning();

    await recordAuditEvent(request, {
      tenantId,
      action: "environment.created",
      resourceType: "environment",
      resourceId: inserted.id,
      metadata: {
        backend: body.backend,
        name: body.name,
        isDefault: body.isDefault ?? false,
      },
    });

    return sanitizeEnvironmentRecord(inserted);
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

    const [existingEnv] = await db
      .select()
      .from(environmentConfigs)
      .where(eq(environmentConfigs.id, id))
      .limit(1);

    if (!existingEnv) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    await assertTenantAccess(request, existingEnv.tenantId);

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body?.name !== undefined) updates.name = body.name;
    if (body?.capabilities !== undefined) updates.capabilities = body.capabilities;
    if (body?.isDefault !== undefined) updates.isDefault = body.isDefault;

    if (body?.config !== undefined) {
      const existingSecrets = environmentSecrets.decryptSecrets(existingEnv.encryptedSecrets ?? null);
      const mergedInput = body.config ?? {};
      const { publicConfig: nextPublicConfig, secrets: nextSecrets } = splitEnvironmentConfig(
        existingEnv.backend,
        mergedInput,
      );

      const secretKeys = new Set(Object.keys(existingSecrets));
      for (const key of Object.keys(mergedInput)) {
        if (secretKeys.has(key) && (mergedInput[key] === "" || mergedInput[key] === null)) {
          delete existingSecrets[key];
        }
      }

      updates.config = {
        ...(existingEnv.config ?? {}),
        ...nextPublicConfig,
      };
      updates.encryptedSecrets = environmentSecrets.encryptSecrets({
        ...existingSecrets,
        ...nextSecrets,
      });
    }

    const [updated] = await db
      .update(environmentConfigs)
      .set(updates)
      .where(eq(environmentConfigs.id, id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    await recordAuditEvent(request, {
      tenantId: existingEnv.tenantId,
      action: "environment.updated",
      resourceType: "environment",
      resourceId: updated.id,
      metadata: {
        backend: updated.backend,
        name: updated.name,
        isDefault: updated.isDefault,
      },
    });

    return sanitizeEnvironmentRecord(updated);
  });

  // DELETE /api/admin/environments/:id — delete environment config
  app.delete("/api/admin/environments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };

    const [existingEnv] = await db
      .select()
      .from(environmentConfigs)
      .where(eq(environmentConfigs.id, id))
      .limit(1);

    if (!existingEnv) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    await assertTenantAccess(request, existingEnv.tenantId);

    const [deleted] = await db
      .delete(environmentConfigs)
      .where(eq(environmentConfigs.id, id))
      .returning();

    if (!deleted) {
      return reply.status(404).send({ error: "Environment config not found" });
    }

    await recordAuditEvent(request, {
      tenantId: existingEnv.tenantId,
      action: "environment.deleted",
      resourceType: "environment",
      resourceId: deleted.id,
      metadata: {
        backend: deleted.backend,
        name: deleted.name,
      },
    });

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

    await assertTenantAccess(request, env.tenantId);

    const cfg = mergeEnvironmentConfig(
      (env.config ?? {}) as Record<string, unknown>,
      environmentSecrets.decryptSecrets(env.encryptedSecrets ?? null),
    );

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
            "-o", "BatchMode=yes",
            "-p", port,
          ];
          if (cfg.allow_insecure_host_key) {
            args.push("-o", "StrictHostKeyChecking=no");
            args.push("-o", "UserKnownHostsFile=/dev/null");
          } else if (cfg.known_hosts_path) {
            args.push("-o", `UserKnownHostsFile=${String(cfg.known_hosts_path)}`);
          }
          args.push(`${user}@${cfg.host}`, "echo ok");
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

  // --- Repos ---

  // GET /api/admin/repos — paginated repo profiles for the default tenant
  app.get("/api/admin/repos", async (request) => {
    const query = request.query as Record<string, string>;
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    if (!tenantId) {
      return {
        repos: [],
        filteredCount: 0,
        totalCount: 0,
        activeCount: 0,
        selectedCount: 0,
        profiledCount: 0,
      };
    }
    const limit = Math.min(parseInt(query?.limit ?? "20", 10), 100);
    const offset = parseInt(query?.offset ?? "0", 10);
    const search = query?.search?.trim() ?? "";
    const status = query?.status; // "selected" | "unselected" | undefined (all)

    // Build where conditions
    const conditions = [eq(repoProfiles.tenantId, tenantId)];
    if (status === "selected" || status === "active") conditions.push(eq(repoProfiles.isSelected, true));
    if (status === "unselected" || status === "inactive") conditions.push(eq(repoProfiles.isSelected, false));
    if (search) {
      conditions.push(sql`${repoProfiles.repoFullName} ILIKE ${"%" + search + "%"}`);
    }

    const where = conditions.length === 1
      ? conditions[0]
      : sql.join(conditions, sql` AND `);

    // Total count (with filters)
    const [{ count: filteredCount }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(repoProfiles)
      .where(where);

    // Paginated rows
    const rows = await db
      .select()
      .from(repoProfiles)
      .where(where)
      .orderBy(
        sql`${repoProfiles.isSelected} DESC`,
        sql`${repoProfiles.isActive} DESC`,
        repoProfiles.repoFullName,
      )
      .limit(limit)
      .offset(offset);

    // Global stats (unfiltered, for header badges)
    const [stats] = await db
      .select({
        totalCount: sql<number>`count(*)::int`,
        activeCount: sql<number>`count(*) FILTER (WHERE ${repoProfiles.isActive})::int`,
        selectedCount: sql<number>`count(*) FILTER (WHERE ${repoProfiles.isSelected})::int`,
        profiledCount: sql<number>`count(*) FILTER (WHERE ${repoProfiles.lastProfiledAt} IS NOT NULL)::int`,
      })
      .from(repoProfiles)
      .where(eq(repoProfiles.tenantId, tenantId));

    return {
      repos: rows.map((r) => ({
        id: r.id,
        repoFullName: r.repoFullName,
        defaultBranch: r.defaultBranch,
        description: r.description,
        isActive: r.isActive,
        isSelected: r.isSelected,
        profile: r.profile,
        lastSyncedAt: r.lastSyncedAt,
        lastProfiledAt: r.lastProfiledAt,
        createdAt: r.createdAt,
      })),
      filteredCount,
      totalCount: stats.totalCount,
      activeCount: stats.activeCount,
      selectedCount: stats.selectedCount,
      profiledCount: stats.profiledCount,
    };
  });

  app.post("/api/admin/repos/selection", async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      repoIds?: string[];
      isSelected?: boolean;
      profileSelected?: boolean;
    };
    const tenantId = await resolveTenantIdFromBody(request, body);
    const repoIds = Array.isArray(body?.repoIds) ? body.repoIds.filter(Boolean) : [];
    const isSelected = body?.isSelected !== false;
    const profileSelected = body?.profileSelected !== false;

    if (repoIds.length === 0) {
      return reply.status(400).send({ error: "repoIds is required" });
    }

    const repos = await db
      .select()
      .from(repoProfiles)
      .where(
        and(
          eq(repoProfiles.tenantId, tenantId),
          inArray(repoProfiles.id, repoIds),
        ),
      );

    if (repos.length === 0) {
      return reply.status(404).send({ error: "No matching repositories found" });
    }

    const now = new Date();
    await db
      .update(repoProfiles)
      .set({ isSelected, updatedAt: now })
      .where(
        and(
          eq(repoProfiles.tenantId, tenantId),
          inArray(repoProfiles.id, repos.map((repo) => repo.id)),
        ),
      );

    let profileQueued = false;
    const reposToProfile = isSelected
      ? repos.filter((repo) => repo.isActive)
      : [];

    if (profileSelected && reposToProfile.length > 0 && repoSyncQueue) {
      await enqueueRepoSync(repoSyncQueue as any, {
        tenantId,
        trigger: "admin.repo_selection",
        repos: reposToProfile.map((repo) => ({
          fullName: repo.repoFullName,
          defaultBranch: repo.defaultBranch,
          action: "selected",
        })),
        enqueuedAt: now.toISOString(),
      });
      profileQueued = true;
    }

    await recordAuditEvent(request, {
      tenantId,
      action: "repo_selection.updated",
      resourceType: "repo_profile",
      metadata: {
        repoIds,
        isSelected,
        profileQueued,
      },
    });

    return {
      updatedCount: repos.length,
      isSelected,
      profileQueued,
      repos: repos.map((repo) => ({
        id: repo.id,
        repoFullName: repo.repoFullName,
        defaultBranch: repo.defaultBranch,
      })),
    };
  });

  // GET /api/admin/repos/github-manage-url — get the GitHub App installation management URL
  app.get("/api/admin/repos/github-manage-url", async (request) => {
    const tenantId = await resolveOptionalTenantIdFromQuery(request);
    if (!tenantId) {
      return { url: null };
    }
    try {
      const creds = await credentialResolver.resolve("github" as IntegrationId, tenantId);
      if (creds?.appSlug) {
        return { url: `https://github.com/apps/${creds.appSlug}/installations/new` };
      }
    } catch {
      // No credentials found
    }
    return { url: null };
  });

  // --- Agent Sessions ---

  // GET /api/admin/sessions — list recent agent sessions
  // When tenantId is provided, filter by tenant; otherwise show all tenants.
  app.get("/api/admin/sessions", async (request) => {
    const query = request.query as Record<string, string>;
    const requestedTenantId = getRequestedTenantIdFromQuery(request);
    const limit = Math.min(parseInt(query?.limit ?? "50", 10), 100);
    const offset = parseInt(query?.offset ?? "0", 10);
    const actor = requireAdminActor(request);
    const accessibleTenantIds = actor.isPlatformAdmin
      ? null
      : await getAccessibleTenantIdsForRequest(request);

    if (!requestedTenantId && accessibleTenantIds && accessibleTenantIds.length === 0) {
      return [];
    }

    const baseQuery = db
      .select()
      .from(agentSessions);

    const sessions = requestedTenantId
      ? await baseQuery
          .where(eq(agentSessions.tenantId, await resolveAuthorizedTenantId(request, db, requestedTenantId)))
          .orderBy(desc(agentSessions.createdAt))
          .limit(limit)
          .offset(offset)
      : actor.isPlatformAdmin
      ? await baseQuery
          .orderBy(desc(agentSessions.createdAt))
          .limit(limit)
          .offset(offset)
      : await baseQuery
          .where(inArray(agentSessions.tenantId, accessibleTenantIds ?? []))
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

    await assertTenantAccess(request, session.tenantId);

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

    await assertTenantAccess(request, session.tenantId);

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

  // --- Jobs Dashboard ---

  // Compute effective display status from run + session state
  const effectiveStatus = (
    ticketStatus: string,
    runStatus: string | undefined,
    sessionStatus: string | undefined,
  ): string => {
    // If an agent_run exists with a terminal status, use it
    if (runStatus && runStatus !== "pending") return runStatus;
    // Infer from session lifecycle
    if (sessionStatus === "running") return "running";
    if (sessionStatus === "provisioning" || sessionStatus === "setup") return "setup";
    if (sessionStatus === "awaiting_input") return "awaiting_input";
    if (sessionStatus === "completed") return "processing";
    if (sessionStatus === "failed") return "failed";
    return ticketStatus; // "pending" = queued
  };

  // GET /api/admin/jobs — paginated list of pipeline jobs with stage progress
  app.get("/api/admin/jobs", async (request) => {
    const query = request.query as Record<string, string>;
    const limit = Math.min(parseInt(query?.limit ?? "20", 10), 100);
    const offset = parseInt(query?.offset ?? "0", 10);
    const requestedTenantId = getRequestedTenantIdFromQuery(request);
    const actor = requireAdminActor(request);
    const tenantScope = requestedTenantId
      ? [await resolveAuthorizedTenantId(request, db, requestedTenantId)]
      : actor.isPlatformAdmin
      ? null
      : await getAccessibleTenantIdsForRequest(request);

    if (tenantScope && tenantScope.length === 0) {
      return {
        jobs: [],
        totalCount: 0,
        stats: { total: 0, running: 0, completed: 0, failed: 0 },
      };
    }

    // 1. Count total tickets
    const totalCountQuery = db
      .select({ count: sql<number>`count(*)::int` })
      .from(tickets);
    const [{ count: totalCount }] = tenantScope
      ? await totalCountQuery.where(inArray(tickets.tenantId, tenantScope))
      : await totalCountQuery;

    // 2. Paginated tickets (most recent first)
    const ticketsBaseQuery = db
      .select()
      .from(tickets);
    const ticketRows = tenantScope
      ? await ticketsBaseQuery
          .where(inArray(tickets.tenantId, tenantScope))
          .orderBy(desc(tickets.createdAt))
          .limit(limit)
          .offset(offset)
      : await ticketsBaseQuery
          .orderBy(desc(tickets.createdAt))
          .limit(limit)
          .offset(offset);

    if (ticketRows.length === 0) {
      return {
        jobs: [],
        totalCount,
        stats: { total: totalCount, running: 0, completed: 0, failed: 0 },
      };
    }

    // 3. Batch-fetch agent_runs for these ticket IDs
    const ticketIds = ticketRows.map((t) => t.id);
    const runs = await db
      .select()
      .from(agentRuns)
      .where(inArray(agentRuns.ticketId, ticketIds));

    // 4. Batch-fetch agent_sessions for these ticket IDs
    const sessions = await db
      .select()
      .from(agentSessions)
      .where(inArray(agentSessions.ticketId, ticketIds));

    // 5. Build lookup maps
    const runsByTicket = new Map<string, (typeof runs)[number][]>();
    for (const r of runs) {
      const arr = runsByTicket.get(r.ticketId) ?? [];
      arr.push(r);
      runsByTicket.set(r.ticketId, arr);
    }
    const sessionsByTicket = new Map<string, (typeof sessions)[number][]>();
    for (const s of sessions) {
      const arr = sessionsByTicket.get(s.ticketId) ?? [];
      arr.push(s);
      sessionsByTicket.set(s.ticketId, arr);
    }

    // 6. Compute stats
    const runStatsBaseQuery = db
      .select({
        status: agentRuns.status,
        count: sql<number>`count(*)::int`,
      })
      .from(agentRuns);
    const runStatsRows = tenantScope
      ? await runStatsBaseQuery
          .where(inArray(agentRuns.tenantId, tenantScope))
          .groupBy(agentRuns.status)
      : await runStatsBaseQuery.groupBy(agentRuns.status);
    const statMap = Object.fromEntries(
      runStatsRows.map((r) => [r.status, r.count]),
    );
    // Count active sessions (running jobs that don't have an agent_run yet)
    const activeSessionsQuery = db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentSessions);
    const [{ count: activeSessions }] = tenantScope
      ? await activeSessionsQuery.where(
          and(
            inArray(agentSessions.status, ["provisioning", "setup", "running", "awaiting_input"]),
            inArray(agentSessions.tenantId, tenantScope),
          ),
        )
      : await activeSessionsQuery.where(
          inArray(agentSessions.status, ["provisioning", "setup", "running", "awaiting_input"]),
        );

    // 7. Assemble response
    const jobs = ticketRows.map((t) => {
      const tRuns = runsByTicket.get(t.id) ?? [];
      const tSessions = sessionsByTicket.get(t.id) ?? [];
      const latestRun = tRuns[0];
      const latestSession = tSessions[0];

      return {
        ticketId: t.id,
        source: t.source,
        title: t.title,
        description: t.description,
        classification: t.classification,
        classificationConfidence: t.classificationConfidence,
        status: effectiveStatus(t.status, latestRun?.status, latestSession?.status),
        runStatus: latestRun?.status ?? null,
        sessionStatus: latestSession?.status ?? null,
        sessionId: latestSession?.id ?? null,
        targetRepo: latestRun?.targetRepo ?? null,
        stagesCompleted: latestRun?.stagesCompleted ?? [],
        failedStage: latestRun?.failedStage ?? null,
        errorMessage: latestRun?.errorMessage ?? latestSession?.error ?? null,
        branchName: latestRun?.branchName ?? null,
        prUrl: latestRun?.prUrl ?? null,
        prNumber: latestRun?.prNumber ?? null,
        filesChanged: latestRun?.filesChanged ?? [],
        durationSeconds: latestRun?.durationSeconds ?? null,
        agentBackend: latestSession?.agentBackend ?? null,
        createdAt: t.createdAt,
        startedAt: latestRun?.startedAt ?? latestSession?.startedAt ?? null,
        completedAt: latestRun?.completedAt ?? latestSession?.completedAt ?? null,
      };
    });

    return {
      jobs,
      totalCount,
      stats: {
        total: totalCount,
        running: activeSessions,
        completed: (statMap.pr_created ?? 0) + (statMap.resolved ?? 0) + (statMap.answered ?? 0),
        failed: statMap.failed ?? 0,
      },
    };
  });

  // GET /api/admin/jobs/:ticketId/detail — full job detail with session logs
  app.get("/api/admin/jobs/:ticketId/detail", async (request, reply) => {
    const { ticketId } = request.params as { ticketId: string };

    const [ticket] = await db
      .select()
      .from(tickets)
      .where(eq(tickets.id, ticketId))
      .limit(1);

    if (!ticket) {
      return reply.status(404).send({ error: "Ticket not found" });
    }

    await assertTenantAccess(request, ticket.tenantId);

    const ticketRuns = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.ticketId, ticketId))
      .orderBy(desc(agentRuns.completedAt));

    const ticketSessions = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.ticketId, ticketId))
      .orderBy(desc(agentSessions.createdAt));

    const runIds = ticketRuns.map((run) => run.id);
    const events = runIds.length === 0
      ? []
      : await db
          .select()
          .from(workflowEvents)
          .where(inArray(workflowEvents.runId, runIds))
          .orderBy(workflowEvents.sequence);

    const artifacts = runIds.length === 0
      ? []
      : await db
          .select()
          .from(workflowArtifacts)
          .where(inArray(workflowArtifacts.runId, runIds))
          .orderBy(workflowArtifacts.createdAt);

    const runProjections = Object.fromEntries(
      ticketRuns.map((run) => {
        const runEvents = events
          .filter((event) => event.runId === run.id)
          .map((event) => ({
            sequence: event.sequence,
            name: event.eventType,
            createdAt: event.createdAt?.toISOString?.() ?? event.createdAt ?? null,
            eventFamily: event.eventFamily,
            sessionId: event.sessionId,
            payload: event.payload,
          }));
        const runArtifacts = artifacts
          .filter((artifact) => artifact.runId === run.id)
          .map((artifact) => ({
            artifactKey: artifact.artifactKey,
            artifactType: artifact.artifactType,
            path: artifact.path,
          }));

        return [
          run.id,
          projectRunDetail({
            events: runEvents,
            artifacts: runArtifacts,
          }),
        ];
      }),
    );

    return { ticket, runs: ticketRuns, sessions: ticketSessions, runProjections };
  });

  app.get("/api/admin/runs/:runId/artifacts/:artifactKey", async (request, reply) => {
    const { runId, artifactKey } = request.params as { runId: string; artifactKey: string };

    const [artifact] = await db
      .select()
      .from(workflowArtifacts)
      .where(
        and(
          eq(workflowArtifacts.runId, runId),
          eq(workflowArtifacts.artifactKey, artifactKey),
        ),
      )
      .limit(1);

    if (!artifact) {
      return reply.status(404).send({ error: "Artifact not found" });
    }

    const [run] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);

    if (!run) {
      return reply.status(404).send({ error: "Run not found" });
    }

    await assertTenantAccess(request, run.tenantId);

    try {
      const raw = await readFile(artifact.path);
      const text = raw.toString("utf-8");
      const maxChars = 200_000;
      return {
        artifactKey: artifact.artifactKey,
        artifactType: artifact.artifactType,
        contentType: artifact.contentType,
        path: artifact.path,
        sizeBytes: artifact.sizeBytes ?? raw.length,
        truncated: text.length > maxChars,
        content: text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated]` : text,
      };
    } catch (error) {
      logger.error({ runId, artifactKey, error }, "Failed to read workflow artifact");
      return reply.status(500).send({ error: "Artifact content could not be loaded" });
    }
  });

  // --- Live Output SSE ---

  // GET /api/admin/tickets/:id/stream — SSE stream for full pipeline lifecycle
  app.get("/api/admin/tickets/:id/stream", async (request, reply) => {
    const { id } = request.params as { id: string };

    // Validate ticket exists
    const [ticket] = await db
      .select()
      .from(tickets)
      .where(eq(tickets.id, id))
      .limit(1);
    if (!ticket) {
      return reply.status(404).send({ error: "Ticket not found" });
    }
    await assertTenantAccess(request, ticket.tenantId);

    const listKey = `ticket:log:${id}`;
    const channel = `ticket:progress:${id}`;

    const redisOpts: { host: string; port: number; password?: string } = {
      host: config.REDIS_HOST,
      port: config.REDIS_PORT,
    };
    if (config.REDIS_PASSWORD) {
      redisOpts.password = config.REDIS_PASSWORD;
    }

    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const keepAlive = setInterval(() => {
      try { raw.write(":\n\n"); } catch { /* client gone */ }
    }, 15000);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      sub.unsubscribe().catch(() => {});
      sub.quit().catch(() => {});
      reader.quit().catch(() => {});
    };

    const sub = new Redis(redisOpts);
    const reader = new Redis(redisOpts);
    request.raw.on("close", cleanup);

    try {
      await streamSseWithReplay({
        raw,
        sub,
        reader,
        listKey,
        channel,
        cleanup,
        isClosed: () => closed,
        shouldCloseAfterReplay: async () => {
          const [latestRun] = await db
            .select()
            .from(agentRuns)
            .where(eq(agentRuns.ticketId, id))
            .orderBy(desc(agentRuns.completedAt))
            .limit(1);
          const [latestSession] = await db
            .select()
            .from(agentSessions)
            .where(eq(agentSessions.ticketId, id))
            .orderBy(desc(agentSessions.createdAt))
            .limit(1);

          const runTerminal = !!latestRun && ["pr_created", "resolved", "answered", "failed"].includes(latestRun.status);
          const sessionTerminal = !!latestSession && ["completed", "failed", "awaiting_input"].includes(latestSession.status);
          return runTerminal || sessionTerminal;
        },
      });
    } catch (err) {
      logger.error({ ticketId: id, error: err }, "Ticket SSE stream error");
      if (!closed) {
        raw.end();
        cleanup();
      }
    }

    return reply;
  });

  // GET /api/admin/sessions/:id/stream — SSE stream of agent stdout/stderr
  app.get("/api/admin/sessions/:id/stream", async (request, reply) => {
    const { id } = request.params as { id: string };

    // Validate session exists
    const [session] = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, id))
      .limit(1);

    if (!session) {
      return reply.status(404).send({ error: "Session not found" });
    }

    await assertTenantAccess(request, session.tenantId);

    const listKey = `session:log:${id}`;
    const channel = `session:progress:${id}`;

    const redisOpts: { host: string; port: number; password?: string } = {
      host: config.REDIS_HOST,
      port: config.REDIS_PORT,
    };
    if (config.REDIS_PASSWORD) {
      redisOpts.password = config.REDIS_PASSWORD;
    }

    // Use raw response for SSE
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    // Keep-alive to prevent proxy timeouts
    const keepAlive = setInterval(() => {
      try { raw.write(":\n\n"); } catch { /* client gone */ }
    }, 15000);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      sub.unsubscribe().catch(() => {});
      sub.quit().catch(() => {});
      reader.quit().catch(() => {});
    };

    // Separate connections: ioredis requires dedicated connection for subscribe
    const sub = new Redis(redisOpts);
    const reader = new Redis(redisOpts);

    request.raw.on("close", cleanup);

    try {
      await streamSseWithReplay({
        raw,
        sub,
        reader,
        listKey,
        channel,
        cleanup,
        isClosed: () => closed,
        shouldCloseAfterReplay: async () => ["completed", "failed"].includes(session.status),
      });
    } catch (err) {
      logger.error({ sessionId: id, error: err }, "SSE stream error");
      if (!closed) {
        raw.end();
        cleanup();
      }
    }

    return reply;
  });
}
