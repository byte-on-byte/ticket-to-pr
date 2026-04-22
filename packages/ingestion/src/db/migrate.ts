import { loadConfig } from "../config.js";
import { logger } from "../shared/logger.js";
import { ensureDatabaseSchema } from "./bootstrap.js";

async function runMigrations() {
  const config = loadConfig();
  logger.info("Running migrations...");
  const result = await ensureDatabaseSchema(config.DATABASE_URL!);
  logger.info(result, "Migrations complete");
}

runMigrations().catch((err) => {
  logger.error(err, "Migration failed");
  process.exit(1);
});
