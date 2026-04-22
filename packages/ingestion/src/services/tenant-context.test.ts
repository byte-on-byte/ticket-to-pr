import { beforeEach, describe, expect, it, vi } from "vitest";

const schemaState = vi.hoisted(() => ({
  tenants: {
    tenantId: "tenantId",
    status: "status",
    githubInstallationId: "githubInstallationId",
  },
  sourceConnections: {
    sourceType: "sourceType",
    sourceIdentifier: "sourceIdentifier",
    tenantId: "tenantId",
  },
}));

vi.mock("../db/schema.js", () => schemaState);

vi.mock("drizzle-orm", () => ({
  eq: (field: string, value: unknown) => ({ type: "eq", field, value }),
  and: (...conditions: Array<{ type: string }>) => ({ type: "and", conditions }),
}));

const {
  findActiveTenantId,
  findTenantIdByGitHubInstallationId,
  findTenantIdForSourceConnection,
  resolveConfiguredTenantId,
  resolveOperationalTenantId,
  resolveWebhookTenantId,
} = await import("./tenant-context.js");

type MockCondition =
  | { type: "eq"; field: string; value: unknown }
  | { type: "and"; conditions: MockCondition[] };

function matchesCondition(
  row: Record<string, unknown>,
  condition?: MockCondition,
): boolean {
  if (!condition) {
    return true;
  }

  if (condition.type === "eq") {
    return row[condition.field] === condition.value;
  }

  return condition.conditions.every((entry) => matchesCondition(row, entry));
}

function createMockDb(options: {
  tenantRows?: Array<Record<string, unknown>>;
  sourceConnectionRows?: Array<Record<string, unknown>>;
} = {}) {
  const { tenantRows = [], sourceConnectionRows = [] } = options;

  return {
    select() {
      return {
        from(table?: object) {
          return {
            where(condition?: MockCondition) {
              return {
                limit: async (count = 1) => {
                  const rows = table === schemaState.tenants
                    ? tenantRows
                    : table === schemaState.sourceConnections
                      ? sourceConnectionRows
                      : [];
                  return rows.filter((row) => matchesCondition(row, condition)).slice(0, count);
                },
              };
            },
          };
        },
      };
    },
  } as any;
}

describe("tenant-context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("resolveConfiguredTenantId", () => {
    it("returns the first configured tenant hint after trimming", () => {
      expect(resolveConfiguredTenantId({
        ZENDESK_TENANT_ID: "  acme-zd  ",
        GCHAT_TENANT_ID: "gchat-team",
        SLACK_TENANT_ID: "slack-team",
      })).toBe("acme-zd");
    });

    it("skips blank tenant hints", () => {
      expect(resolveConfiguredTenantId({
        ZENDESK_TENANT_ID: "   ",
        GCHAT_TENANT_ID: "",
        SLACK_TENANT_ID: " slack-team ",
      })).toBe("slack-team");
    });

    it("returns null when nothing is configured", () => {
      expect(resolveConfiguredTenantId({})).toBeNull();
    });
  });

  describe("resolveOperationalTenantId", () => {
    it("prefers the explicit tenant id", async () => {
      const db = createMockDb({
        tenantRows: [{ tenantId: "active-tenant", status: "active" }],
      });

      await expect(resolveOperationalTenantId(db, {
        explicitTenantId: "  requested-tenant ",
        configuredTenantId: "configured-tenant",
      })).resolves.toBe("requested-tenant");
    });

    it("falls back to the configured tenant id before probing active tenants", async () => {
      const db = createMockDb({
        tenantRows: [{ tenantId: "active-tenant", status: "active" }],
      });

      await expect(resolveOperationalTenantId(db, {
        configuredTenantId: "  configured-tenant ",
      })).resolves.toBe("configured-tenant");
    });

    it("uses the first active tenant when there is no explicit or configured tenant", async () => {
      const db = createMockDb({
        tenantRows: [
          { tenantId: "active-tenant", status: "active" },
          { tenantId: "second-tenant", status: "active" },
        ],
      });

      await expect(resolveOperationalTenantId(db)).resolves.toBe("active-tenant");
    });

    it("falls back to default when no active tenant exists", async () => {
      const db = createMockDb();

      await expect(resolveOperationalTenantId(db)).resolves.toBe("default");
      await expect(resolveOperationalTenantId(db, { fallbackTenantId: "workspace-default" }))
        .resolves.toBe("workspace-default");
    });
  });

  describe("source connection lookups", () => {
    it("finds a tenant by source connection", async () => {
      const db = createMockDb({
        sourceConnectionRows: [
          {
            sourceType: "slack",
            sourceIdentifier: "T123",
            tenantId: "acme",
          },
        ],
      });

      await expect(findTenantIdForSourceConnection(db, "slack", "T123")).resolves.toBe("acme");
    });

    it("returns null when no source connection exists", async () => {
      const db = createMockDb();

      await expect(findTenantIdForSourceConnection(db, "slack", "missing")).resolves.toBeNull();
    });
  });

  describe("resolveWebhookTenantId", () => {
    it("prefers an explicit tenant id over request hints and mappings", async () => {
      const db = createMockDb({
        sourceConnectionRows: [{ sourceType: "slack", sourceIdentifier: "T123", tenantId: "mapped" }],
      });

      await expect(resolveWebhookTenantId(db, {
        explicitTenantId: " explicit-tenant ",
        requestTenantId: "request-tenant",
        sourceType: "slack",
        sourceIdentifier: "T123",
      })).resolves.toBe("explicit-tenant");
    });

    it("uses request tenant hints before source connection mappings", async () => {
      const db = createMockDb({
        sourceConnectionRows: [{ sourceType: "slack", sourceIdentifier: "T123", tenantId: "mapped" }],
      });

      await expect(resolveWebhookTenantId(db, {
        requestTenantId: " request-tenant ",
        sourceType: "slack",
        sourceIdentifier: "T123",
      })).resolves.toBe("request-tenant");
    });

    it("uses source connection mappings when no explicit tenant hint exists", async () => {
      const db = createMockDb({
        sourceConnectionRows: [{ sourceType: "gchat", sourceIdentifier: "spaces/AAA", tenantId: "gchat-tenant" }],
      });

      await expect(resolveWebhookTenantId(db, {
        sourceType: "gchat",
        sourceIdentifier: "spaces/AAA",
      })).resolves.toBe("gchat-tenant");
    });

    it("fails closed instead of guessing the first active tenant", async () => {
      const db = createMockDb({
        tenantRows: [{ tenantId: "active-tenant", status: "active" }],
      });

      await expect(resolveWebhookTenantId(db, {
        sourceType: "zendesk",
        sourceIdentifier: "unknown-subdomain",
      })).resolves.toBeNull();
    });
  });

  describe("GitHub installation lookup", () => {
    it("finds the tenant owning a GitHub installation id", async () => {
      const db = createMockDb({
        tenantRows: [
          { tenantId: "acme", status: "active", githubInstallationId: 42 },
          { tenantId: "other", status: "active", githubInstallationId: 7 },
        ],
      });

      await expect(findTenantIdByGitHubInstallationId(db, 42)).resolves.toBe("acme");
    });

    it("returns null when no tenant matches the installation id", async () => {
      const db = createMockDb({
        tenantRows: [{ tenantId: "acme", status: "active", githubInstallationId: 42 }],
      });

      await expect(findTenantIdByGitHubInstallationId(db, 999)).resolves.toBeNull();
    });
  });

  describe("findActiveTenantId", () => {
    it("returns the first active tenant", async () => {
      const db = createMockDb({
        tenantRows: [{ tenantId: "acme", status: "active" }],
      });

      await expect(findActiveTenantId(db)).resolves.toBe("acme");
    });

    it("returns null when the tenant table is empty", async () => {
      await expect(findActiveTenantId(createMockDb())).resolves.toBeNull();
    });
  });
});
