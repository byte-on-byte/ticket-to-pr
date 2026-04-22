import { beforeEach, describe, expect, it, vi } from "vitest";

const tenantContextState = vi.hoisted(() => ({
  resolveWebhookTenantId: vi.fn(),
}));

vi.mock("../../services/tenant-context.js", () => ({
  resolveWebhookTenantId: tenantContextState.resolveWebhookTenantId,
}));

const { resolveZendeskWebhookCredentialsForRequest } = await import("./webhook.js");

describe("resolveZendeskWebhookCredentialsForRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves env webhook secrets as the legacy fallback", async () => {
    const credentialResolver = { resolve: vi.fn() } as any;

    await expect(resolveZendeskWebhookCredentialsForRequest({
      ZENDESK_WEBHOOK_SECRET: "env-secret",
    } as any, {} as any, credentialResolver, {
      subdomain: "acme",
    })).resolves.toEqual({
      webhookToken: null,
      webhookSecret: "env-secret",
    });

    expect(credentialResolver.resolve).not.toHaveBeenCalled();
  });

  it("loads token and secret for the resolved tenant", async () => {
    tenantContextState.resolveWebhookTenantId.mockResolvedValue("acme");
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({
        webhookToken: "tenant-token",
        webhookSecret: "tenant-secret",
      }),
    } as any;

    await expect(resolveZendeskWebhookCredentialsForRequest({} as any, {} as any, credentialResolver, {
      subdomain: "acme",
      requestTenantId: "request-tenant",
    })).resolves.toEqual({
      webhookToken: "tenant-token",
      webhookSecret: "tenant-secret",
    });

    expect(tenantContextState.resolveWebhookTenantId).toHaveBeenCalledWith(
      {},
      {
        explicitTenantId: undefined,
        requestTenantId: "request-tenant",
        sourceType: "zendesk",
        sourceIdentifier: "acme",
      },
    );
    expect(credentialResolver.resolve).toHaveBeenCalledWith("zendesk", "acme");
  });

  it("fails closed when no tenant can be resolved from the request", async () => {
    tenantContextState.resolveWebhookTenantId.mockResolvedValue(null);
    const credentialResolver = { resolve: vi.fn() } as any;

    await expect(resolveZendeskWebhookCredentialsForRequest({} as any, {} as any, credentialResolver, {
      subdomain: "unknown",
    })).resolves.toEqual({
      webhookToken: null,
      webhookSecret: null,
    });

    expect(credentialResolver.resolve).not.toHaveBeenCalled();
  });
});
