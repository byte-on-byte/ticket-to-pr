import type {
  IntegrationId,
  IntegrationProvider,
  IntegrationStatus,
  ConnectionStatus,
  HealthCheckResult,
} from "./types.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import { logger } from "../shared/logger.js";

/** Optional callback to check whether a tenant is currently active. */
export type TenantStatusChecker = (tenantId: string) => Promise<string | null>;

/** TTL for cached health check results (5 minutes). */
const HEALTH_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedHealth {
  result: HealthCheckResult;
  cachedAt: number;
}

export class IntegrationRegistry {
  private providers = new Map<IntegrationId, IntegrationProvider>();
  /** Keyed by `${integrationId}:${tenantId}` */
  private healthCache = new Map<string, CachedHealth>();
  private tenantStatusChecker: TenantStatusChecker | null = null;

  /** Register a callback to check tenant status (active/inactive/suspended). */
  setTenantStatusChecker(checker: TenantStatusChecker): void {
    this.tenantStatusChecker = checker;
  }

  private cacheKey(id: IntegrationId, tenantId: string): string {
    return `${id}:${tenantId}`;
  }

  register(provider: IntegrationProvider): void {
    this.providers.set(provider.manifest.id, provider);
    logger.info(
      { integration: provider.manifest.id },
      "Integration provider registered",
    );
  }

  get(id: IntegrationId): IntegrationProvider | undefined {
    return this.providers.get(id);
  }

  getAll(): IntegrationProvider[] {
    return Array.from(this.providers.values());
  }

  /** Invalidate cached health result for a specific integration + tenant. */
  invalidateHealthCache(id: IntegrationId, tenantId: string): void {
    this.healthCache.delete(this.cacheKey(id, tenantId));
  }

  async getStatus(
    id: IntegrationId,
    tenantId: string,
    credentialResolver: CredentialResolver,
  ): Promise<IntegrationStatus | null> {
    const provider = this.providers.get(id);
    if (!provider) return null;

    const creds = await credentialResolver.resolve(id, tenantId);
    let status: ConnectionStatus = "not_configured";
    let healthResult: HealthCheckResult | undefined;

    if (Object.keys(creds).length > 0) {
      status = "configured";

      // For integrations that preserve credentials on disconnect (e.g. GitHub),
      // check whether the tenant is actually active.
      if (this.tenantStatusChecker) {
        const tenantStatus = await this.tenantStatusChecker(tenantId);
        if (tenantStatus === "inactive" || tenantStatus === "suspended") {
          status = "disconnected";
        }
      }

      // Check cache with TTL — never auto-trigger a health check
      const key = this.cacheKey(id, tenantId);
      const cached = this.healthCache.get(key);
      if (cached && Date.now() - cached.cachedAt < HEALTH_CACHE_TTL_MS) {
        healthResult = cached.result;
        if (healthResult.healthy) {
          status = "connected";
        } else if (status !== "disconnected") {
          status = "error";
        }
      }
    }

    return {
      id,
      manifest: provider.manifest,
      status,
      lastHealthCheck: healthResult,
    };
  }

  async getAllStatuses(
    tenantId: string,
    credentialResolver: CredentialResolver,
  ): Promise<IntegrationStatus[]> {
    const statuses: IntegrationStatus[] = [];
    for (const id of this.providers.keys()) {
      const status = await this.getStatus(id, tenantId, credentialResolver);
      if (status) statuses.push(status);
    }
    return statuses;
  }

  async runHealthCheck(
    id: IntegrationId,
    tenantId: string,
  ): Promise<HealthCheckResult> {
    const provider = this.providers.get(id);
    if (!provider) {
      return {
        healthy: false,
        message: `Unknown integration: ${id}`,
        checkedAt: new Date().toISOString(),
      };
    }

    const key = this.cacheKey(id, tenantId);

    try {
      const result = await provider.checkHealth(tenantId);
      this.healthCache.set(key, { result, cachedAt: Date.now() });
      return result;
    } catch (err) {
      const result: HealthCheckResult = {
        healthy: false,
        message: err instanceof Error ? err.message : "Health check failed",
        checkedAt: new Date().toISOString(),
      };
      this.healthCache.set(key, { result, cachedAt: Date.now() });
      return result;
    }
  }

  async runAllHealthChecks(tenantId: string): Promise<void> {
    for (const id of this.providers.keys()) {
      await this.runHealthCheck(id, tenantId);
    }
  }
}
