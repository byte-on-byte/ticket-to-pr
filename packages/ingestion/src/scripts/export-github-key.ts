/**
 * One-off script: Exports the GitHub App private key from encrypted DB storage to a PEM file.
 *
 * Usage:
 *   npx tsx src/scripts/export-github-key.ts <tenant_id> <output_path>
 */
import "dotenv/config";
import fs from "node:fs";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, and } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { EncryptionService } from "../services/encryption.js";

const tenantId = process.argv[2] ?? "default";
const outputPath = process.argv[3] ?? "github-app.pem";

const dbUrl = (process.env.DATABASE_URL ?? "").replace("postgresql+asyncpg://", "postgresql://");
const encryptionKey = process.env.ENCRYPTION_KEY ?? "";

if (!dbUrl || !encryptionKey) {
  console.error("DATABASE_URL and ENCRYPTION_KEY are required");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: dbUrl });
const db = drizzle(pool, { schema });
const encryption = new EncryptionService(encryptionKey);

async function main() {
  const configs = await db
    .select()
    .from(schema.integrationConfigs)
    .where(eq(schema.integrationConfigs.integrationId, "github"));

  const config = configs.find((c) => c.tenantId === tenantId) ?? configs[0];
  if (!config) {
    console.error("No GitHub integration config found");
    process.exit(1);
  }

  const creds = JSON.parse(encryption.decrypt(config.encryptedCredentials));

  console.log(`App ID: ${creds.appId}`);
  console.log(`App slug: ${creds.appSlug}`);
  console.log(`Owner: ${creds.ownerLogin}`);

  fs.writeFileSync(outputPath, creds.privateKey, { mode: 0o600 });
  console.log(`Private key written to: ${outputPath}`);
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => pool.end());
