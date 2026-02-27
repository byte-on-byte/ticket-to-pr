/**
 * CLI script to migrate existing environment variable credentials into the
 * encrypted database store. This allows users to transition from env-var-based
 * config to the admin dashboard without downtime.
 *
 * Usage:
 *   npm run admin:import-env -- --tenant-id=my-org
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { getDb, closeDb } from "../db/connection.js";
import { CredentialResolver } from "../services/credential-resolver.js";
import { logger } from "../shared/logger.js";

async function main() {
  const args = process.argv.slice(2);
  const tenantIdArg = args.find((a) => a.startsWith("--tenant-id="));
  const tenantId = tenantIdArg?.split("=")[1] ?? "default";
  const dryRun = args.includes("--dry-run");

  const config = loadConfig();

  if (!config.ENCRYPTION_KEY) {
    console.error("Error: ENCRYPTION_KEY must be set to import credentials.");
    console.error("Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"");
    process.exit(1);
  }

  if (!config.DATABASE_URL) {
    console.error("Error: DATABASE_URL must be set.");
    process.exit(1);
  }
  const db = getDb(config.DATABASE_URL);
  const resolver = new CredentialResolver(db, config);

  let importedCount = 0;

  // Import GitHub credentials
  if (config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY_PATH) {
    const creds: Record<string, string> = {
      appId: config.GITHUB_APP_ID,
    };

    try {
      creds.privateKey = readFileSync(config.GITHUB_APP_PRIVATE_KEY_PATH, "utf-8");
    } catch {
      console.warn(`Warning: Could not read GitHub private key from ${config.GITHUB_APP_PRIVATE_KEY_PATH}`);
    }

    if (config.GITHUB_APP_WEBHOOK_SECRET) {
      creds.webhookSecret = config.GITHUB_APP_WEBHOOK_SECRET;
    }
    if (config.GITHUB_APP_INSTALLATION_ID) {
      creds.installationId = String(config.GITHUB_APP_INSTALLATION_ID);
    }

    if (dryRun) {
      console.log(`[DRY RUN] Would import GitHub credentials: ${Object.keys(creds).join(", ")}`);
    } else {
      await resolver.store("github", tenantId, creds);
      console.log(`Imported GitHub credentials (${Object.keys(creds).length} fields)`);
    }
    importedCount++;
  }

  // Import Zendesk credentials
  if (config.ZENDESK_SUBDOMAIN) {
    const creds: Record<string, string> = {
      subdomain: config.ZENDESK_SUBDOMAIN,
    };
    if (config.ZENDESK_EMAIL) creds.email = config.ZENDESK_EMAIL;
    if (config.ZENDESK_API_TOKEN) creds.apiToken = config.ZENDESK_API_TOKEN;
    if (config.ZENDESK_WEBHOOK_SECRET) creds.webhookSecret = config.ZENDESK_WEBHOOK_SECRET;

    if (dryRun) {
      console.log(`[DRY RUN] Would import Zendesk credentials: ${Object.keys(creds).join(", ")}`);
    } else {
      await resolver.store("zendesk", tenantId, creds);
      console.log(`Imported Zendesk credentials (${Object.keys(creds).length} fields)`);
    }
    importedCount++;
  }

  // Import GChat credentials
  if (config.GCHAT_WEBHOOK_TOKEN || config.GCHAT_SERVICE_ACCOUNT_KEY_PATH) {
    const creds: Record<string, string> = {};

    if (config.GCHAT_WEBHOOK_TOKEN) creds.webhookToken = config.GCHAT_WEBHOOK_TOKEN;
    if (config.GCHAT_SERVICE_ACCOUNT_KEY_PATH) {
      try {
        creds.serviceAccountKey = readFileSync(config.GCHAT_SERVICE_ACCOUNT_KEY_PATH, "utf-8");
      } catch {
        console.warn(`Warning: Could not read GChat service account key from ${config.GCHAT_SERVICE_ACCOUNT_KEY_PATH}`);
        creds.serviceAccountKeyPath = config.GCHAT_SERVICE_ACCOUNT_KEY_PATH;
      }
    }
    if (config.GCHAT_OAUTH_CLIENT_ID) creds.oauthClientId = config.GCHAT_OAUTH_CLIENT_ID;
    if (config.GCHAT_OAUTH_CLIENT_SECRET) creds.oauthClientSecret = config.GCHAT_OAUTH_CLIENT_SECRET;
    if (config.GCHAT_OAUTH_REFRESH_TOKEN) creds.oauthRefreshToken = config.GCHAT_OAUTH_REFRESH_TOKEN;

    if (dryRun) {
      console.log(`[DRY RUN] Would import GChat credentials: ${Object.keys(creds).join(", ")}`);
    } else {
      await resolver.store("gchat", tenantId, creds);
      console.log(`Imported GChat credentials (${Object.keys(creds).length} fields)`);
    }
    importedCount++;
  }

  if (importedCount === 0) {
    console.log("No credentials found in environment variables to import.");
  } else {
    console.log(`\nDone! Imported ${importedCount} integration(s) for tenant "${tenantId}".`);
    if (!dryRun) {
      console.log("You can now remove the corresponding environment variables.");
    }
  }

  await closeDb();
}

main().catch((err) => {
  logger.error(err, "Import failed");
  process.exit(1);
});
