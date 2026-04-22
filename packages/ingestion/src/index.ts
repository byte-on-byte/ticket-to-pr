import "dotenv/config";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import { loadConfig } from "./config.js";
import { logger } from "./shared/logger.js";
import { AppError } from "./shared/errors.js";
import { getDb, closeDb } from "./db/connection.js";
import { getTicketQueue, closeTicketQueue } from "./queue/producer.js";
import { getRepoSyncQueue, closeRepoSyncQueue } from "./queue/repo-sync-producer.js";
import { SourceRegistry } from "./sources/registry.js";
import { ZendeskSource } from "./sources/zendesk/webhook.js";
import { GChatSource } from "./sources/gchat/webhook.js";
import { SlackSource } from "./sources/slack/webhook.js";
import { OutputRegistry } from "./outputs/registry.js";
import { GitHubPRChannel } from "./outputs/github/pr.js";
import { ZendeskNotifierChannel } from "./outputs/zendesk/notifier.js";
import { GChatNotifierChannel } from "./outputs/gchat/notifier.js";
import { SlackNotifierChannel } from "./outputs/slack/notifier.js";
import { createResultWorker } from "./queue/result-worker.js";
import { registerGitHubAppWebhook } from "./webhooks/github-app.js";
import { TenantResolver } from "./services/tenant-resolver.js";
import { IntegrationRegistry } from "./integrations/registry.js";
import { CredentialResolver } from "./services/credential-resolver.js";
import { GitHubProvider } from "./integrations/github/provider.js";
import { ZendeskProvider } from "./integrations/zendesk/provider.js";
import { GChatProvider } from "./integrations/gchat/provider.js";
import { SlackProvider } from "./integrations/slack/provider.js";
import { CodexProvider } from "./integrations/codex/provider.js";
import { ClaudeCodeProvider } from "./integrations/claude-code/provider.js";
import { OpenCodeProvider } from "./integrations/opencode/provider.js";
import { registerAdminPlugin } from "./admin/index.js";
import { ensureDatabaseSchema } from "./db/bootstrap.js";

async function main() {
  const config = loadConfig();
  const app = Fastify({ logger: false });
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });
  await app.register(fastifyRateLimit, {
    global: true,
    max: config.NODE_ENV === "test" ? 1000 : 300,
    timeWindow: 60 * 1000,
    skipOnError: true,
  });

  // Global error handler — ensures AppError subclasses return the correct HTTP status
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      logger.warn(
        { url: request.url, code: error.code, statusCode: error.statusCode },
        error.message,
      );
      return reply.status(error.statusCode).send({
        statusCode: error.statusCode,
        error: error.code,
        message: error.message,
      });
    }
    logger.error({ url: request.url, error }, "Unhandled error");
    return reply.status(500).send({
      statusCode: 500,
      error: "INTERNAL_ERROR",
      message: "Internal server error",
    });
  });

  // Store raw body for webhook signature verification
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      const raw = body as string;
      if (!raw || raw.length === 0) {
        (req as any).rawBody = raw;
        done(null, {});
        return;
      }
      try {
        const json = JSON.parse(raw);
        (req as any).rawBody = raw;
        done(null, json);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  // Initialize infrastructure
  if (!config.DATABASE_URL) {
    throw new Error("DATABASE_URL is required. Run 'ttpr setup' to configure.");
  }
  await ensureDatabaseSchema(config.DATABASE_URL);
  const db = getDb(config.DATABASE_URL);
  const queue = getTicketQueue(config.REDIS_HOST, config.REDIS_PORT);
  const repoSyncQueue = getRepoSyncQueue(config.REDIS_HOST, config.REDIS_PORT);

  // Initialize tenant resolver
  const tenantResolver = new TenantResolver(db);

  // Initialize credential resolver + integration registry
  const credentialResolver = new CredentialResolver(db, config);
  const integrationRegistry = new IntegrationRegistry();

  // Wire up tenant status checker so the registry can detect inactive tenants
  integrationRegistry.setTenantStatusChecker(async (tenantId) => {
    try {
      const { tenants: tenantsTable } = await import("./db/schema.js");
      const [row] = await db
        .select({ status: tenantsTable.status })
        .from(tenantsTable)
        .where(eq(tenantsTable.tenantId, tenantId))
        .limit(1);
      return row?.status ?? null;
    } catch {
      return null;
    }
  });

  // Register integration providers
  const githubProvider = new GitHubProvider(config, db);
  githubProvider.setCredentialResolver(credentialResolver);
  integrationRegistry.register(githubProvider);

  const zendeskProvider = new ZendeskProvider(config, db);
  zendeskProvider.setCredentialResolver(credentialResolver);
  zendeskProvider.setTenantResolver(tenantResolver);
  integrationRegistry.register(zendeskProvider);

  const gchatProvider = new GChatProvider(config, db);
  gchatProvider.setCredentialResolver(credentialResolver);
  gchatProvider.setTenantResolver(tenantResolver);
  integrationRegistry.register(gchatProvider);

  const slackProvider = new SlackProvider(config, db);
  slackProvider.setCredentialResolver(credentialResolver);
  slackProvider.setTenantResolver(tenantResolver);
  integrationRegistry.register(slackProvider);

  const codexProvider = new CodexProvider(config, db);
  codexProvider.setCredentialResolver(credentialResolver);
  integrationRegistry.register(codexProvider);

  const claudeCodeProvider = new ClaudeCodeProvider(config, db);
  claudeCodeProvider.setCredentialResolver(credentialResolver);
  integrationRegistry.register(claudeCodeProvider);

  const openCodeProvider = new OpenCodeProvider(config, db);
  openCodeProvider.setCredentialResolver(credentialResolver);
  integrationRegistry.register(openCodeProvider);

  // Register provider-specific routes (OAuth callbacks, file uploads)
  for (const provider of integrationRegistry.getAll()) {
    provider.registerRoutes(app);
  }

  // Register admin API + UI
  await registerAdminPlugin(app, config, integrationRegistry, credentialResolver, db, repoSyncQueue);

  // Register source integrations
  const sourceRegistry = new SourceRegistry();

  // Always register Zendesk source — credentials may come from env vars or DB.
  sourceRegistry.register(new ZendeskSource(config, db, queue, tenantResolver, credentialResolver));
  // Always register GChat source — webhook token may come from env vars or DB.
  sourceRegistry.register(new GChatSource(config, db, queue, tenantResolver, credentialResolver));

  // Always register Slack source — credentials may come from env vars or DB.
  // The handler responds to Slack's url_verification challenge even without credentials.
  sourceRegistry.register(new SlackSource(config, db, queue, tenantResolver, credentialResolver));

  // Register routes from all sources
  for (const source of sourceRegistry.getAll()) {
    source.registerRoutes(app);
  }

  // Register GitHub App webhook (tenant onboarding).
  // Always registered — webhook secret is resolved per-request from DB or env.
  registerGitHubAppWebhook(app, config, db, tenantResolver, credentialResolver, repoSyncQueue);

  // Register output channels
  const outputRegistry = new OutputRegistry();

  // Always register GitHub PR channel — credentials (appId, privateKey)
  // resolved from DB or env vars at delivery time via CredentialResolver.
  outputRegistry.register(new GitHubPRChannel(config, db, credentialResolver));

  // Always register Zendesk notifier — credentials are resolved from env var
  // or from DB-stored credentials (via CredentialResolver) at delivery time.
  outputRegistry.register(new ZendeskNotifierChannel(config, credentialResolver));

  // Always register GChat notifier — credentials are resolved from env var
  // or from DB-stored credentials (via CredentialResolver) at delivery time.
  outputRegistry.register(new GChatNotifierChannel(config, credentialResolver));

  // Always register Slack notifier — bot token is resolved from env var
  // or from DB-stored credentials (via CredentialResolver) at delivery time.
  outputRegistry.register(new SlackNotifierChannel(config, credentialResolver));

  // Start result worker
  const resultWorker = createResultWorker(config, db, outputRegistry);

  // Health check
  app.get("/health", async () => ({ status: "ok" }));

  // Periodic integration health checks (every 15 minutes)
  const HEALTH_CHECK_INTERVAL = 15 * 60 * 1000;
  const healthCheckTimer = setInterval(async () => {
    try {
      await integrationRegistry.runAllHealthChecks("default");
      logger.debug("Periodic integration health checks completed");
    } catch (err) {
      logger.warn({ error: err }, "Periodic health check failed");
    }
  }, HEALTH_CHECK_INTERVAL);

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down...");
    clearInterval(healthCheckTimer);
    await app.close();
    await resultWorker.close();
    await closeTicketQueue();
    await closeRepoSyncQueue();
    await closeDb();
    logger.info("Shutdown complete");
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Start server
  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  logger.info({ port: config.PORT }, "Ingestion service listening");
}

main().catch((err) => {
  logger.error(err, "Failed to start ingestion service");
  process.exit(1);
});
