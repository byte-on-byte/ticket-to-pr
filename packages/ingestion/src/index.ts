import "dotenv/config";
import Fastify from "fastify";
import { loadConfig } from "./config.js";
import { logger } from "./shared/logger.js";
import { getDb, closeDb } from "./db/connection.js";
import { getTicketQueue, closeTicketQueue } from "./queue/producer.js";
import { SourceRegistry } from "./sources/registry.js";
import { ZendeskSource } from "./sources/zendesk/webhook.js";
import { GChatSource } from "./sources/gchat/webhook.js";
import { OutputRegistry } from "./outputs/registry.js";
import { GitHubPRChannel } from "./outputs/github/pr.js";
import { ZendeskNotifierChannel } from "./outputs/zendesk/notifier.js";
import { GChatNotifierChannel } from "./outputs/gchat/notifier.js";
import { createResultWorker } from "./queue/result-worker.js";
import { registerGitHubAppWebhook } from "./webhooks/github-app.js";
import { TenantResolver } from "./services/tenant-resolver.js";

async function main() {
  const config = loadConfig();
  const app = Fastify({ logger: false });

  // Store raw body for webhook signature verification
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      try {
        const json = JSON.parse(body as string);
        (req as any).rawBody = body;
        done(null, json);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  // Initialize infrastructure
  const db = getDb(config.DATABASE_URL);
  const queue = getTicketQueue(config.REDIS_HOST, config.REDIS_PORT);

  // Initialize tenant resolver
  const tenantResolver = new TenantResolver(db);

  // Register source plugins
  const sourceRegistry = new SourceRegistry();

  if (config.ZENDESK_WEBHOOK_SECRET) {
    sourceRegistry.register(new ZendeskSource(config, db, queue, tenantResolver));
  }
  if (config.GCHAT_WEBHOOK_TOKEN) {
    sourceRegistry.register(new GChatSource(config, db, queue, tenantResolver));
  }

  // Register routes from all sources
  for (const source of sourceRegistry.getAll()) {
    source.registerRoutes(app);
  }

  // Register GitHub App webhook (tenant onboarding)
  if (config.GITHUB_APP_WEBHOOK_SECRET) {
    registerGitHubAppWebhook(app, config, db, tenantResolver);
  }

  // Register output channels
  const outputRegistry = new OutputRegistry();

  if (config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY_PATH) {
    outputRegistry.register(new GitHubPRChannel(config, db));
  }
  if (config.ZENDESK_SUBDOMAIN) {
    outputRegistry.register(new ZendeskNotifierChannel(config));
  }
  if (config.GCHAT_SERVICE_ACCOUNT_KEY_PATH) {
    outputRegistry.register(new GChatNotifierChannel(config));
  }

  // Start result worker
  const resultWorker = createResultWorker(config, db, outputRegistry);

  // Health check
  app.get("/health", async () => ({ status: "ok" }));

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down...");
    await app.close();
    await resultWorker.close();
    await closeTicketQueue();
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
