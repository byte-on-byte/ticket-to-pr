import { eq } from "drizzle-orm";
import type { Octokit } from "@octokit/rest";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../../config.js";
import * as schema from "../../db/schema.js";
import { getInstallationOctokit } from "./auth.js";
import { logger } from "../../shared/logger.js";

export async function getOctokitForTenant(
  config: Config,
  db: NodePgDatabase<typeof schema>,
  tenantId: string,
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

  return getInstallationOctokit(config, installationId);
}
