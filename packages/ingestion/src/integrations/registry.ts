import type {
  IntegrationId,
  IntegrationProvider,
  IntegrationStatus,
  ConnectionStatus,
  HealthCheckResult,
} from "./types.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import { logger } from "../shared/logger.js";

export class IntegrationRegistry {
  private providers = new Map<IntegrationId, IntegrationProvider>();
  private healthCache = new Map<IntegrationId, HealthCheckResult>();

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

  async getStatus(
    id: IntegrationId,
    tenantId: string,
    credentialResolver: CredentialResolver,
  ): Promise<IntegrationStatus | null> {
    const provider = this.providers.get(id);
    if (!provider) return null;

    const creds = await credentialResolver.resolve(id, tenantId);
    let status: ConnectionStatus = "not_configured";

    if (Object.keys(creds).length > 0) {
      status = "configured";
      // Auto-run health check on first access if not cached
      let cached = this.healthCache.get(id);
      if (!cached) {
        try {
          cached = await provider.checkHealth(tenantId);
          this.healthCache.set(id, cached);
        } catch {
          // Ignore — leave as "configured"
        }
      }
      if (cached?.healthy) {
        status = "connected";
      } else if (cached && !cached.healthy) {
        status = "error";
      }
    }

    return {
      id,
      manifest: provider.manifest,
      status,
      lastHealthCheck: this.healthCache.get(id),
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

    try {
      const result = await provider.checkHealth(tenantId);
      this.healthCache.set(id, result);
      return result;
    } catch (err) {
      const result: HealthCheckResult = {
        healthy: false,
        message: err instanceof Error ? err.message : "Health check failed",
        checkedAt: new Date().toISOString(),
      };
      this.healthCache.set(id, result);
      return result;
    }
  }

  async runAllHealthChecks(tenantId: string): Promise<void> {
    for (const id of this.providers.keys()) {
      await this.runHealthCheck(id, tenantId);
    }
  }
}
