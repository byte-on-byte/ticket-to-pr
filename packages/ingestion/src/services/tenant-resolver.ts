import { eq, and } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { tenants, sourceConnections } from "../db/schema.js";
import { logger } from "../shared/logger.js";

export interface ResolveOptions {
  explicitTenantId?: string;
  metadata?: Record<string, unknown>;
  githubInstallationId?: number;
  githubOrg?: string;
}

export interface ResolvedTenant {
  tenantId: string;
  source: "connection_lookup" | "config_override" | "tenant_match" | "new_tenant";
  /** Tenant status from DB. Null if status could not be determined. */
  tenantStatus?: string | null;
}

export class TenantResolver {
  constructor(private db: NodePgDatabase<any>) {}

  async resolveExisting(
    sourceType: string,
    sourceIdentifier: string,
    opts: ResolveOptions = {},
  ): Promise<ResolvedTenant | null> {
    const log = logger.child({ sourceType, sourceIdentifier });

    if (opts.explicitTenantId) {
      const [tenantRow] = await this.db
        .select({ status: tenants.status })
        .from(tenants)
        .where(eq(tenants.tenantId, opts.explicitTenantId))
        .limit(1);
      return {
        tenantId: opts.explicitTenantId,
        source: "config_override",
        tenantStatus: tenantRow?.status ?? null,
      };
    }

    const existing = await this.db
      .select({ tenantId: sourceConnections.tenantId })
      .from(sourceConnections)
      .where(
        and(
          eq(sourceConnections.sourceType, sourceType),
          eq(sourceConnections.sourceIdentifier, sourceIdentifier),
        ),
      )
      .limit(1);

    if (existing.length === 0) {
      log.warn("No existing tenant binding found for source");
      return null;
    }

    const [tenantRow] = await this.db
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.tenantId, existing[0].tenantId))
      .limit(1);

    return {
      tenantId: existing[0].tenantId,
      source: "connection_lookup",
      tenantStatus: tenantRow?.status ?? null,
    };
  }

  async bindSourceConnection(
    sourceType: string,
    sourceIdentifier: string,
    tenantId: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.upsertTenant(tenantId, {});
    await this.upsertConnection(sourceType, sourceIdentifier, tenantId, metadata);
  }

  async resolve(
    sourceType: string,
    sourceIdentifier: string,
    opts: ResolveOptions = {},
  ): Promise<ResolvedTenant> {
    const log = logger.child({ sourceType, sourceIdentifier });

    // Step 1: Config override always wins (e.g. ZENDESK_TENANT_ID, GCHAT_TENANT_ID)
    if (opts.explicitTenantId) {
      await this.upsertTenant(opts.explicitTenantId, opts);
      await this.upsertConnection(sourceType, sourceIdentifier, opts.explicitTenantId, opts.metadata);
      log.info({ tenantId: opts.explicitTenantId }, "Resolved tenant via config override");
      return { tenantId: opts.explicitTenantId, source: "config_override" };
    }

    // Step 2: Look up existing source connection
    const existing = await this.db
      .select({ tenantId: sourceConnections.tenantId })
      .from(sourceConnections)
      .where(
        and(
          eq(sourceConnections.sourceType, sourceType),
          eq(sourceConnections.sourceIdentifier, sourceIdentifier),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      // Fetch tenant status to let callers know if tenant is active
      const [tenantRow] = await this.db
        .select({ status: tenants.status })
        .from(tenants)
        .where(eq(tenants.tenantId, existing[0].tenantId))
        .limit(1);
      log.debug({ tenantId: existing[0].tenantId }, "Resolved tenant via connection lookup");
      return { tenantId: existing[0].tenantId, source: "connection_lookup", tenantStatus: tenantRow?.status ?? null };
    }

    // Step 3: Match existing tenant where sourceIdentifier == tenantId
    const matchingTenant = await this.db
      .select({ tenantId: tenants.tenantId, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.tenantId, sourceIdentifier))
      .limit(1);

    if (matchingTenant.length > 0) {
      await this.upsertConnection(sourceType, sourceIdentifier, sourceIdentifier, opts.metadata);
      log.info({ tenantId: sourceIdentifier }, "Resolved tenant via tenant match");
      return { tenantId: sourceIdentifier, source: "tenant_match", tenantStatus: matchingTenant[0].status };
    }

    // Step 4: Create new tenant + connection
    await this.upsertTenant(sourceIdentifier, opts);
    await this.upsertConnection(sourceType, sourceIdentifier, sourceIdentifier, opts.metadata);
    log.info({ tenantId: sourceIdentifier }, "Created new tenant");
    return { tenantId: sourceIdentifier, source: "new_tenant" };
  }

  private async upsertTenant(
    tenantId: string,
    opts: ResolveOptions,
  ): Promise<void> {
    await this.db
      .insert(tenants)
      .values({
        tenantId,
        githubInstallationId: opts.githubInstallationId,
        githubOrg: opts.githubOrg,
        status: "active",
      })
      .onConflictDoUpdate({
        target: tenants.tenantId,
        set: {
          ...(opts.githubInstallationId !== undefined && {
            githubInstallationId: opts.githubInstallationId,
          }),
          ...(opts.githubOrg !== undefined && { githubOrg: opts.githubOrg }),
          // Don't force status to "active" — respect explicit deactivation.
          // Only the installation webhook and reconnect flow should reactivate.
          updatedAt: new Date(),
        },
      });
  }

  private async upsertConnection(
    sourceType: string,
    sourceIdentifier: string,
    tenantId: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.db
      .insert(sourceConnections)
      .values({
        sourceType,
        sourceIdentifier,
        tenantId,
        metadata: metadata ?? {},
      })
      .onConflictDoUpdate({
        target: [sourceConnections.sourceType, sourceConnections.sourceIdentifier],
        set: {
          tenantId,
          metadata: metadata ?? {},
          updatedAt: new Date(),
        },
      });
  }
}
