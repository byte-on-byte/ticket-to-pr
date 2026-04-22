import { beforeEach, describe, expect, it, vi } from "vitest";

const tenantContextState = vi.hoisted(() => ({
  resolveWebhookTenantId: vi.fn(),
}));

vi.mock("../../services/tenant-context.js", () => ({
  resolveWebhookTenantId: tenantContextState.resolveWebhookTenantId,
}));

const {
  extractGChatSourceIdentifier,
  resolveGChatWebhookTokenForRequest,
} = await import("./webhook.js");

describe("extractGChatSourceIdentifier", () => {
  it("extracts the space from message payloads", () => {
    expect(extractGChatSourceIdentifier({
      chat: {
        messagePayload: {
          space: { name: "spaces/AAA" },
        },
      },
    })).toBe("spaces/AAA");
  });

  it("extracts the space from top-level event payloads", () => {
    expect(extractGChatSourceIdentifier({
      space: { name: "spaces/BBB" },
    })).toBe("spaces/BBB");
  });
});

describe("resolveGChatWebhookTokenForRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prefers the env webhook token when configured", async () => {
    const credentialResolver = { resolve: vi.fn() } as any;

    await expect(resolveGChatWebhookTokenForRequest({
      GCHAT_WEBHOOK_TOKEN: "env-token",
    } as any, {} as any, credentialResolver, {
      sourceIdentifier: "spaces/AAA",
    })).resolves.toBe("env-token");

    expect(tenantContextState.resolveWebhookTenantId).not.toHaveBeenCalled();
    expect(credentialResolver.resolve).not.toHaveBeenCalled();
  });

  it("loads the token for the resolved tenant", async () => {
    tenantContextState.resolveWebhookTenantId.mockResolvedValue("acme");
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({ webhookToken: "tenant-token" }),
    } as any;

    await expect(resolveGChatWebhookTokenForRequest({} as any, {} as any, credentialResolver, {
      sourceIdentifier: "spaces/AAA",
      requestTenantId: "request-tenant",
    })).resolves.toBe("tenant-token");

    expect(tenantContextState.resolveWebhookTenantId).toHaveBeenCalledWith(
      {},
      {
        explicitTenantId: undefined,
        requestTenantId: "request-tenant",
        sourceType: "gchat",
        sourceIdentifier: "spaces/AAA",
      },
    );
    expect(credentialResolver.resolve).toHaveBeenCalledWith("gchat", "acme");
  });

  it("fails closed when no tenant can be resolved", async () => {
    tenantContextState.resolveWebhookTenantId.mockResolvedValue(null);
    const credentialResolver = { resolve: vi.fn() } as any;

    await expect(resolveGChatWebhookTokenForRequest({} as any, {} as any, credentialResolver, {
      sourceIdentifier: "spaces/UNKNOWN",
    })).resolves.toBeNull();

    expect(credentialResolver.resolve).not.toHaveBeenCalled();
  });
});
