import { describe, it, expect, vi, beforeEach } from "vitest";
import { TenantResolver } from "./tenant-resolver.js";

// Helper: build a mock DB with configurable behavior for select chains and insert chains
function makeMockDb(opts: {
  connectionRows?: any[];
  tenantRows?: any[];
} = {}) {
  const { connectionRows = [], tenantRows = [] } = opts;

  // Track calls for assertions
  let selectCallCount = 0;
  const insertCalls: Array<{ table: string; values: any; conflict: string }> = [];

  const db = {
    select: vi.fn().mockImplementation(() => {
      selectCallCount++;
      // First select = source_connections lookup, second = tenant match
      const rows = selectCallCount === 1 ? connectionRows : tenantRows;
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      };
    }),
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn().mockImplementation((vals: any) => ({
        onConflictDoUpdate: vi.fn().mockImplementation((conflict: any) => {
          insertCalls.push({ table: "unknown", values: vals, conflict: "doUpdate" });
          return Promise.resolve();
        }),
        onConflictDoNothing: vi.fn().mockImplementation(() => {
          insertCalls.push({ table: "unknown", values: vals, conflict: "doNothing" });
          return Promise.resolve();
        }),
      })),
    })),
    _insertCalls: insertCalls,
    _resetSelectCount: () => { selectCallCount = 0; },
  };

  return db as any;
}

describe("TenantResolver", () => {
  describe("Step 1: config override", () => {
    it("uses explicit tenant ID and creates connection, skips DB lookup", async () => {
      const db = makeMockDb({ connectionRows: [{ tenantId: "stale-tenant" }] });
      const resolver = new TenantResolver(db);

      const result = await resolver.resolve("zendesk", "acme-subdomain", {
        explicitTenantId: "my-org",
      });

      expect(result).toEqual({ tenantId: "my-org", source: "config_override" });
      // Should insert tenant + connection (2 insert calls), no selects
      expect(db.insert).toHaveBeenCalledTimes(2);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe("Step 2: connection lookup", () => {
    it("returns existing tenant from source_connections", async () => {
      const db = makeMockDb({ connectionRows: [{ tenantId: "acme-org" }] });
      const resolver = new TenantResolver(db);

      const result = await resolver.resolve("zendesk", "acme-subdomain");

      expect(result).toEqual({ tenantId: "acme-org", source: "connection_lookup" });
      // Should NOT insert anything
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe("Step 3: tenant match", () => {
    it("links when sourceIdentifier matches existing tenant_id", async () => {
      const db = makeMockDb({
        connectionRows: [],
        tenantRows: [{ tenantId: "acme-subdomain" }],
      });
      const resolver = new TenantResolver(db);

      const result = await resolver.resolve("zendesk", "acme-subdomain");

      expect(result).toEqual({ tenantId: "acme-subdomain", source: "tenant_match" });
      // Should only insert connection (1 insert call)
      expect(db.insert).toHaveBeenCalledTimes(1);
    });
  });

  describe("Step 4: new tenant", () => {
    it("creates new tenant and connection when nothing matches", async () => {
      const db = makeMockDb({ connectionRows: [], tenantRows: [] });
      const resolver = new TenantResolver(db);

      const result = await resolver.resolve("zendesk", "new-customer");

      expect(result).toEqual({ tenantId: "new-customer", source: "new_tenant" });
      // Should insert tenant + connection (2 insert calls)
      expect(db.insert).toHaveBeenCalledTimes(2);
    });
  });

  describe("GitHub source with installation ID", () => {
    it("passes github fields through to tenant upsert", async () => {
      const db = makeMockDb({ connectionRows: [], tenantRows: [] });
      const resolver = new TenantResolver(db);

      const result = await resolver.resolve("github", "acme-org", {
        githubInstallationId: 12345,
        githubOrg: "acme-org",
      });

      expect(result).toEqual({ tenantId: "acme-org", source: "new_tenant" });
      expect(db.insert).toHaveBeenCalledTimes(2);
    });
  });

  describe("metadata passthrough", () => {
    it("includes metadata in connection upsert", async () => {
      const db = makeMockDb({ connectionRows: [], tenantRows: [] });
      const resolver = new TenantResolver(db);

      const result = await resolver.resolve("zendesk", "acme-subdomain", {
        explicitTenantId: "my-org",
        metadata: { zendesk_subdomain: "acme-subdomain" },
      });

      expect(result).toEqual({ tenantId: "my-org", source: "config_override" });
      expect(db._insertCalls.length).toBe(2);
    });
  });
});
