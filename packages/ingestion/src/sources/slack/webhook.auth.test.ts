import { beforeEach, describe, expect, it, vi } from "vitest";

const tenantContextState = vi.hoisted(() => ({
  resolveWebhookTenantId: vi.fn(),
}));

vi.mock("../../services/tenant-context.js", () => ({
  resolveWebhookTenantId: tenantContextState.resolveWebhookTenantId,
}));

const { resolveSlackSigningSecretForRequest } = await import("./webhook.js");

describe("resolveSlackSigningSecretForRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prefers the env signing secret when configured", async () => {
    const credentialResolver = { resolve: vi.fn() } as any;

    await expect(resolveSlackSigningSecretForRequest({
      SLACK_SIGNING_SECRET: "env-secret",
    } as any, {} as any, credentialResolver, {
      teamId: "T123",
    })).resolves.toBe("env-secret");

    expect(tenantContextState.resolveWebhookTenantId).not.toHaveBeenCalled();
    expect(credentialResolver.resolve).not.toHaveBeenCalled();
  });

  it("loads the signing secret for the mapped tenant", async () => {
    tenantContextState.resolveWebhookTenantId.mockResolvedValue("acme");
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({ signingSecret: "tenant-secret" }),
    } as any;

    await expect(resolveSlackSigningSecretForRequest({} as any, {} as any, credentialResolver, {
      teamId: "T123",
      requestTenantId: "request-tenant",
    })).resolves.toBe("tenant-secret");

    expect(tenantContextState.resolveWebhookTenantId).toHaveBeenCalledWith(
      {},
      {
        explicitTenantId: undefined,
        requestTenantId: "request-tenant",
        sourceType: "slack",
        sourceIdentifier: "T123",
      },
    );
    expect(credentialResolver.resolve).toHaveBeenCalledWith("slack", "acme");
  });

  it("fails closed when no tenant can be resolved", async () => {
    tenantContextState.resolveWebhookTenantId.mockResolvedValue(null);
    const credentialResolver = { resolve: vi.fn() } as any;

    await expect(resolveSlackSigningSecretForRequest({} as any, {} as any, credentialResolver, {
      teamId: "T999",
    })).resolves.toBeNull();

    expect(credentialResolver.resolve).not.toHaveBeenCalled();
  });
});
