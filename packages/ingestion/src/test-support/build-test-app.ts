import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import fastify from "fastify";
import fastifyStatic from "@fastify/static";

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function buildTestApp() {
  const app = fastify({ logger: false });
  const uiDir = join(__dirname, "..", "admin", "ui");

  if (!existsSync(uiDir)) {
    throw new Error(`Admin UI directory not found: ${uiDir}`);
  }

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/admin", async (_request, reply) => reply.redirect("/admin/"));

  await app.register(fastifyStatic, {
    root: uiDir,
    prefix: "/admin/",
    decorateReply: false,
  });

  return app;
}
