import { describe, expect, it } from "vitest";

import {
  ForbiddenTenantAccessError,
  type AdminActor,
  resolveOptionalTenantForActor,
  resolveTenantForActor,
} from "./authz.js";

function createActor(overrides: Partial<AdminActor> = {}): AdminActor {
  return {
    id: "user-1",
    email: "operator@example.com",
    displayName: "Operator",
    isPlatformAdmin: false,
    tenantRoles: [],
    authSource: "session",
    ...overrides,
  };
}

describe("resolveTenantForActor", () => {
  it("allows platform admins to select any known tenant", () => {
    const actor = createActor({ isPlatformAdmin: true });

    expect(resolveTenantForActor({
      actor,
      requestedTenantId: "tenant-b",
      accessibleTenantIds: ["tenant-a", "tenant-b"],
    })).toBe("tenant-b");
  });

  it("defaults tenant-scoped actors to their first accessible tenant", () => {
    const actor = createActor({
      tenantRoles: [
        { tenantId: "tenant-a", role: "tenant_admin" },
        { tenantId: "tenant-b", role: "tenant_viewer" },
      ],
    });

    expect(resolveTenantForActor({
      actor,
      accessibleTenantIds: ["tenant-a", "tenant-b"],
    })).toBe("tenant-a");
  });

  it("rejects tenant selections outside the actor scope", () => {
    const actor = createActor({
      tenantRoles: [{ tenantId: "tenant-a", role: "tenant_admin" }],
    });

    expect(() => resolveTenantForActor({
      actor,
      requestedTenantId: "tenant-b",
      accessibleTenantIds: ["tenant-a"],
    })).toThrow(ForbiddenTenantAccessError);
  });

  it("allows platform admins to operate without a tenant during bootstrap", () => {
    const actor = createActor({ isPlatformAdmin: true });

    expect(resolveOptionalTenantForActor({
      actor,
      accessibleTenantIds: [],
    })).toBeNull();
  });
});
