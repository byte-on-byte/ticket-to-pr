import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { sourceConnections, tenants } from "../db/schema.js";

type TenantHintConfig = {
  ZENDESK_TENANT_ID?: string;
  GCHAT_TENANT_ID?: string;
  SLACK_TENANT_ID?: string;
};

function normalizeTenantId(value?: string | null): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

export function resolveConfiguredTenantId(
  config: TenantHintConfig,
): string | null {
  return normalizeTenantId(config.ZENDESK_TENANT_ID)
    ?? normalizeTenantId(config.GCHAT_TENANT_ID)
    ?? normalizeTenantId(config.SLACK_TENANT_ID)
    ?? null;
}

export async function findActiveTenantId(
  db: NodePgDatabase<any>,
): Promise<string | null> {
  try {
    const [first] = await db
      .select({ tenantId: tenants.tenantId })
      .from(tenants)
      .where(eq(tenants.status, "active"))
      .limit(1);

    return first?.tenantId ?? null;
  } catch {
    return null;
  }
}

export async function resolveOperationalTenantId(
  db: NodePgDatabase<any>,
  options: {
    explicitTenantId?: string | null;
    configuredTenantId?: string | null;
    fallbackTenantId?: string;
  } = {},
): Promise<string> {
  return normalizeTenantId(options.explicitTenantId)
    ?? normalizeTenantId(options.configuredTenantId)
    ?? await findActiveTenantId(db)
    ?? options.fallbackTenantId
    ?? "default";
}

export async function findTenantIdForSourceConnection(
  db: NodePgDatabase<any>,
  sourceType: string,
  sourceIdentifier?: string | null,
): Promise<string | null> {
  const normalizedSourceIdentifier = sourceIdentifier?.trim();
  if (!normalizedSourceIdentifier) {
    return null;
  }

  const [connection] = await db
    .select({ tenantId: sourceConnections.tenantId })
    .from(sourceConnections)
    .where(
      and(
        eq(sourceConnections.sourceType, sourceType),
        eq(sourceConnections.sourceIdentifier, normalizedSourceIdentifier),
      ),
    )
    .limit(1);

  return connection?.tenantId ?? null;
}

export async function resolveWebhookTenantId(
  db: NodePgDatabase<any>,
  options: {
    explicitTenantId?: string | null;
    requestTenantId?: string | null;
    sourceType: string;
    sourceIdentifier?: string | null;
  },
): Promise<string | null> {
  return normalizeTenantId(options.explicitTenantId)
    ?? normalizeTenantId(options.requestTenantId)
    ?? await findTenantIdForSourceConnection(
      db,
      options.sourceType,
      options.sourceIdentifier,
    );
}

export async function findTenantIdByGitHubInstallationId(
  db: NodePgDatabase<any>,
  installationId?: number | null,
): Promise<string | null> {
  if (!installationId) {
    return null;
  }

  const [tenant] = await db
    .select({ tenantId: tenants.tenantId })
    .from(tenants)
    .where(eq(tenants.githubInstallationId, installationId))
    .limit(1);

  return tenant?.tenantId ?? null;
}
