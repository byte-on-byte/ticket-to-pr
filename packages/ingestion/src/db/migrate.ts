import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { loadConfig } from "../config.js";
import { logger } from "../shared/logger.js";

async function runMigrations() {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });

  const db = drizzle(pool);

  logger.info("Running migrations...");
  await migrate(db, { migrationsFolder: "./drizzle" });
  logger.info("Migrations complete");

  await pool.end();
}

runMigrations().catch((err) => {
  logger.error(err, "Migration failed");
  process.exit(1);
});
