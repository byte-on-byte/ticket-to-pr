import { eq } from "drizzle-orm";
import type { Octokit } from "@octokit/rest";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import * as schema from "../../db/schema.js";
import { getInstallationOctokit } from "./auth.js";
import { logger } from "../../shared/logger.js";

export async function getOctokitForTenant(
  config: Config,
  db: NodePgDatabase<typeof schema>,
  tenantId: string,
  credentialResolver?: CredentialResolver,
): Promise<Octokit> {
  const [tenant] = await db
    .select({ githubInstallationId: schema.tenants.githubInstallationId })
    .from(schema.tenants)
    .where(eq(schema.tenants.tenantId, tenantId))
    .limit(1);

  const installationId = tenant?.githubInstallationId ?? config.GITHUB_APP_INSTALLATION_ID;

  if (!installationId) {
    throw new Error(
      `No GitHub installation found for tenant "${tenantId}". ` +
        "Either set github_installation_id on the tenant or set GITHUB_APP_INSTALLATION_ID in the environment.",
    );
  }

  if (!tenant?.githubInstallationId) {
    logger.info(
      { tenantId, installationId },
      "Using fallback GITHUB_APP_INSTALLATION_ID for tenant",
    );
  }

  // Resolve app credentials from DB (appId + PEM private key), fall back to env vars
  let credentials: { appId: string; privateKey: string } | undefined;
  if (credentialResolver) {
    try {
      const creds = await credentialResolver.resolve("github", tenantId);
      if (creds.appId && creds.privateKey) {
        credentials = { appId: creds.appId, privateKey: creds.privateKey };
      }
    } catch (err) {
      logger.warn({ tenantId, error: err }, "Failed to resolve GitHub credentials from DB");
    }
  }

  return getInstallationOctokit(config, installationId, credentials);
}
