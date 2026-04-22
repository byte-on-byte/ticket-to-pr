/**
 * One-off script: Links a GitHub App installation to an existing tenant.
 *
 * Usage:
 *   npx tsx src/scripts/link-github-tenant.ts <tenant_id>
 *
 * This script:
 * 1. Reads encrypted GitHub credentials from the DB (stored by the manifest flow)
 * 2. Authenticates as the GitHub App to list installations
 * 3. Updates the tenant with github_installation_id and github_org
 * 4. Copies GitHub integration_configs to the target tenant (if different)
 * 5. Inserts the installation's repos into repo_profiles
 */
import "dotenv/config";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import * as schema from "../db/schema.js";
import { EncryptionService } from "../services/encryption.js";

const tenantId = process.argv[2];
if (!tenantId) {
  console.error("Usage: npx tsx src/scripts/link-github-tenant.ts <tenant_id>");
  process.exit(1);
}

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const encryptionKey = process.env.ENCRYPTION_KEY;
if (!encryptionKey) {
  console.error("ENCRYPTION_KEY is required");
  process.exit(1);
}

// Use the non-async driver URL (remove +asyncpg if present)
const pgUrl = dbUrl.replace("postgresql+asyncpg://", "postgresql://");
const pool = new pg.Pool({ connectionString: pgUrl });
const db = drizzle(pool, { schema });
const encryption = new EncryptionService(encryptionKey);

async function main() {
  // 1. Load GitHub credentials (try target tenant first, then "default")
  let githubConfig = await db
    .select()
    .from(schema.integrationConfigs)
    .where(eq(schema.integrationConfigs.integrationId, "github"))
    .then((rows) => rows.find((r) => r.tenantId === tenantId) ?? rows.find((r) => r.tenantId === "default"));

  if (!githubConfig) {
    console.error("No GitHub integration found in integration_configs table");
    process.exit(1);
  }

  const creds = JSON.parse(encryption.decrypt(githubConfig.encryptedCredentials));
  console.log(`Found GitHub App: appId=${creds.appId}, slug=${creds.appSlug}, owner=${creds.ownerLogin}`);

  // 2. Authenticate as the App and list installations
  const auth = createAppAuth({
    appId: creds.appId,
    privateKey: creds.privateKey,
  });

  const appOctokit = new Octokit({ authStrategy: createAppAuth, auth: { appId: creds.appId, privateKey: creds.privateKey } });

  const { data: installations } = await appOctokit.apps.listInstallations();
  console.log(`Found ${installations.length} installation(s)`);

  if (installations.length === 0) {
    console.error("No installations found. Please install the GitHub App on your repos first.");
    process.exit(1);
  }

  // Pick the first installation (or the one matching ownerLogin)
  const installation = installations.find(
    (i) => i.account?.login?.toLowerCase() === creds.ownerLogin?.toLowerCase(),
  ) ?? installations[0];

  const installationId = installation.id;
  const orgLogin = installation.account!.login!;
  console.log(`Using installation: id=${installationId}, org=${orgLogin}`);

  // 3. List repos accessible to this installation
  const installOctokit = new Octokit({
    authStrategy: createAppAuth,
    auth: { appId: creds.appId, privateKey: creds.privateKey, installationId },
  });

  const { data: repoData } = await installOctokit.apps.listReposAccessibleToInstallation({ per_page: 100 });
  const repos = repoData.repositories;
  console.log(`Found ${repos.length} accessible repo(s): ${repos.map((r) => r.full_name).join(", ")}`);

  // 4. Update the tenant with GitHub info
  const [updatedTenant] = await db
    .update(schema.tenants)
    .set({
      githubInstallationId: installationId,
      githubOrg: orgLogin,
      updatedAt: new Date(),
    })
    .where(eq(schema.tenants.tenantId, tenantId))
    .returning();

  if (!updatedTenant) {
    console.error(`Tenant "${tenantId}" not found in the tenants table`);
    process.exit(1);
  }
  console.log(`Updated tenant "${tenantId}": github_installation_id=${installationId}, github_org=${orgLogin}`);

  // 5. Copy GitHub credentials to the target tenant if stored under a different tenant
  if (githubConfig.tenantId !== tenantId) {
    await db
      .insert(schema.integrationConfigs)
      .values({
        integrationId: "github",
        tenantId,
        encryptedCredentials: githubConfig.encryptedCredentials,
        configuredAt: new Date(),
      })
      .onConflictDoNothing();
    console.log(`Copied GitHub credentials to tenant "${tenantId}"`);
  }

  // 6. Insert repos into repo_profiles
  for (const repo of repos) {
    await db
      .insert(schema.repoProfiles)
      .values({
        tenantId,
        repoFullName: repo.full_name,
        defaultBranch: repo.default_branch ?? "main",
        isActive: true,
        isSelected: true,
        lastSyncedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log(`Added repo: ${repo.full_name} (default_branch: ${repo.default_branch ?? "main"})`);
  }

  console.log("\nDone! The tenant is now linked to the GitHub App.");
  console.log("Send a new @mention in Slack to test the full pipeline.");
}

main()
  .catch((err) => {
    console.error("Error:", err);
    process.exit(1);
  })
  .finally(() => pool.end());
