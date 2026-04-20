import { buildTestApp } from "../../src/test-support/build-test-app.js";

const port = Number(process.env.PLAYWRIGHT_PORT || "4173");

const app = await buildTestApp();
await app.listen({ port, host: "127.0.0.1" });

const shutdown = async () => {
  await app.close();
  process.exit(0);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
