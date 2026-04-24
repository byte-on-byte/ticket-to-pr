import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import type { Config } from "../config.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import { registerAdminRoutes } from "./routes.js";
import { logger } from "../shared/logger.js";
import {
  AdminAuthenticationError,
  authenticateAdminRequest,
} from "./security.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function registerAdminPlugin(
  app: FastifyInstance,
  config: Config,
  integrationRegistry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
  db: NodePgDatabase<any>,
  repoSyncQueue?: { add: (...args: any[]) => Promise<any> },
): Promise<void> {
  await app.register(fastifyCookie);

  // Admin authentication hook for /admin/* and /api/admin/* routes.
  app.addHook("onRequest", async (request, reply) => {
    try {
      await authenticateAdminRequest(request, reply, config, db);
    } catch (error) {
      const statusCode = (
        error instanceof AdminAuthenticationError
        || (typeof error === "object" && error !== null && typeof (error as { statusCode?: unknown }).statusCode === "number")
      )
        ? Number((error as { statusCode: number }).statusCode)
        : null;

      if (!statusCode) {
        throw error;
      }

      if (request.url.startsWith("/api/admin/")) {
        return reply.status(statusCode).send({ error: (error as Error).message });
      }

      return reply.status(statusCode).type("text/html").send(
        "<!DOCTYPE html><html><body><h1>Authentication required</h1><p>Sign in through the configured admin access gateway and try again.</p></body></html>",
      );
    }
  });

  // Error handler for admin API routes — return structured JSON instead of stack traces
  app.addHook("onError", async (request, reply, error) => {
    if (request.url.startsWith("/api/admin/")) {
      logger.error({ url: request.url, error }, "Admin API error");
      if (!reply.sent) {
        const statusCode = typeof (error as { statusCode?: unknown }).statusCode === "number"
          ? Number((error as { statusCode: number }).statusCode)
          : 500;
        return reply.status(statusCode).send({
          statusCode,
          error: statusCode === 403 ? "FORBIDDEN" : "Internal Server Error",
          message: error.message ?? "An unexpected error occurred",
        });
      }
    }
  });

  // Register API routes
  registerAdminRoutes(app, config, integrationRegistry, credentialResolver, db, repoSyncQueue);

  // Serve static admin UI
  // Works in both dev (src/admin/ui) and prod (dist/admin/ui — copied by build script)
  const uiDir = join(__dirname, "ui");

  if (!existsSync(uiDir)) {
    logger.warn(
      { expected: uiDir },
      "Admin UI directory not found. If running from dist/, ensure 'npm run build' was used.",
    );
    app.get("/admin/", async (_request, reply) => {
      reply.type("text/html").send(
        `<!DOCTYPE html><html><body>
          <h1>ticket-to-pr Admin</h1>
          <p>Admin UI files not found. Run <code>npm run build</code> to copy static assets.</p>
          <p>API available at <a href="/api/admin/integrations">/api/admin/integrations</a></p>
        </body></html>`,
      );
    });
    return;
  }

  // Redirect /admin to /admin/ so both URLs work
  app.get("/admin", async (_request, reply) => {
    return reply.redirect("/admin/");
  });

  await app.register(fastifyStatic, {
    root: uiDir,
    prefix: "/admin/",
    decorateReply: false,
  });

  logger.info({ uiDir }, "Admin UI registered at /admin/");
}
