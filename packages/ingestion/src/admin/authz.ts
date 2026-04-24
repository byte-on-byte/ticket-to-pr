export type TenantAdminRole =
  | "tenant_admin"
  | "tenant_operator"
  | "tenant_viewer";

export type AdminActor = {
  id: string;
  email: string;
  displayName: string | null;
  isPlatformAdmin: boolean;
  tenantRoles: Array<{
    tenantId: string;
    role: TenantAdminRole;
  }>;
  authSource: "api_key" | "proxy_header" | "session";
};

const roleRank: Record<TenantAdminRole, number> = {
  tenant_viewer: 1,
  tenant_operator: 2,
  tenant_admin: 3,
};

export class ForbiddenTenantAccessError extends Error {
  readonly statusCode = 403;

  constructor(message = "You do not have access to that tenant.") {
    super(message);
    this.name = "ForbiddenTenantAccessError";
  }
}

export function getAccessibleTenantIds(actor: AdminActor): string[] {
  return [...new Set(actor.tenantRoles.map((entry) => entry.tenantId))];
}

export function actorHasTenantRole(
  actor: AdminActor,
  tenantId: string,
  minimumRole: TenantAdminRole = "tenant_viewer",
): boolean {
  if (actor.isPlatformAdmin) {
    return true;
  }

  const assigned = actor.tenantRoles.find((entry) => entry.tenantId === tenantId);
  if (!assigned) {
    return false;
  }

  return roleRank[assigned.role] >= roleRank[minimumRole];
}

export function resolveTenantForActor(options: {
  actor: AdminActor;
  requestedTenantId?: string | null;
  accessibleTenantIds: string[];
}): string {
  const { actor, requestedTenantId, accessibleTenantIds } = options;
  const normalizedRequestedTenantId = requestedTenantId?.trim() || null;

  if (normalizedRequestedTenantId) {
    if (!accessibleTenantIds.includes(normalizedRequestedTenantId) && !actor.isPlatformAdmin) {
      throw new ForbiddenTenantAccessError();
    }
    return normalizedRequestedTenantId;
  }

  const [firstTenantId] = accessibleTenantIds;
  if (firstTenantId) {
    return firstTenantId;
  }

  if (actor.isPlatformAdmin) {
    throw new ForbiddenTenantAccessError("No tenant is available yet.");
  }

  throw new ForbiddenTenantAccessError("You are not assigned to any tenant.");
}

export function resolveOptionalTenantForActor(options: {
  actor: AdminActor;
  requestedTenantId?: string | null;
  accessibleTenantIds: string[];
}): string | null {
  const { actor, requestedTenantId, accessibleTenantIds } = options;
  const normalizedRequestedTenantId = requestedTenantId?.trim() || null;

  if (normalizedRequestedTenantId) {
    if (!accessibleTenantIds.includes(normalizedRequestedTenantId) && !actor.isPlatformAdmin) {
      throw new ForbiddenTenantAccessError();
    }
    return normalizedRequestedTenantId;
  }

  const [firstTenantId] = accessibleTenantIds;
  if (firstTenantId) {
    return firstTenantId;
  }

  if (actor.isPlatformAdmin) {
    return null;
  }

  throw new ForbiddenTenantAccessError("You are not assigned to any tenant.");
}
