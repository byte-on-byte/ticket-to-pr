import { beforeEach, describe, expect, it, vi } from "vitest";

const tenantContextState = vi.hoisted(() => ({
  findTenantIdByGitHubInstallationId: vi.fn(),
}));

vi.mock("../services/tenant-context.js", () => ({
  findTenantIdByGitHubInstallationId: tenantContextState.findTenantIdByGitHubInstallationId,
}));

const { resolveGitHubWebhookSecret } = await import("./github-app.js");

function makeDbMock(rows: Array<{ tenantId: string }>) {
  return {
    select: vi.fn(() => {
      const builder: {
        from: ReturnType<typeof vi.fn>;
        where: ReturnType<typeof vi.fn>;
        limit: ReturnType<typeof vi.fn>;
      } = {
        from: vi.fn(() => builder),
        where: vi.fn(() => builder),
        limit: vi.fn().mockResolvedValue(rows),
      };
      return builder;
    }),
  } as any;
}

describe("resolveGitHubWebhookSecret", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads the secret for the installation account login first", async () => {
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({ webhookSecret: "tenant-secret" }),
    } as any;

    await expect(resolveGitHubWebhookSecret({
      installation: {
        id: 42,
        account: { login: "acme" },
      },
    }, {} as any, credentialResolver, {} as any)).resolves.toBe("tenant-secret");

    expect(credentialResolver.resolve).toHaveBeenCalledWith("github", "acme");
    expect(tenantContextState.findTenantIdByGitHubInstallationId).not.toHaveBeenCalled();
  });

  it("falls back to installation id lookup instead of guessing the first active tenant", async () => {
    tenantContextState.findTenantIdByGitHubInstallationId.mockResolvedValue("tenant-by-installation");
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({ webhookSecret: "installation-secret" }),
    } as any;

    await expect(resolveGitHubWebhookSecret({
      installation: {
        id: 42,
        account: {},
      },
    }, {} as any, credentialResolver, {} as any)).resolves.toBe("installation-secret");

    expect(tenantContextState.findTenantIdByGitHubInstallationId).toHaveBeenCalledWith({}, 42);
    expect(credentialResolver.resolve).toHaveBeenCalledTimes(1);
    expect(credentialResolver.resolve).toHaveBeenCalledWith("github", "tenant-by-installation");
  });

  it("uses the env fallback when tenant-specific credentials are unavailable", async () => {
    tenantContextState.findTenantIdByGitHubInstallationId.mockResolvedValue(null);
    const credentialResolver = {
      resolve: vi.fn().mockRejectedValue(new Error("not found")),
    } as any;

    await expect(resolveGitHubWebhookSecret({
      installation: {
        id: 99,
        account: {},
      },
      sender: { login: "octocat" },
    }, {
      GITHUB_APP_WEBHOOK_SECRET: "env-secret",
    } as any, credentialResolver, {} as any)).resolves.toBe("env-secret");
  });

  it("returns null when no tenant-specific or env secret can be found", async () => {
    tenantContextState.findTenantIdByGitHubInstallationId.mockResolvedValue(null);
    const credentialResolver = {
      resolve: vi.fn().mockRejectedValue(new Error("not found")),
    } as any;

    await expect(resolveGitHubWebhookSecret({
      installation: {
        id: 99,
        account: {},
      },
    }, {} as any, credentialResolver, {} as any)).resolves.toBeNull();
  });

  it("falls back to the only configured GitHub tenant when the payload cannot identify one", async () => {
    tenantContextState.findTenantIdByGitHubInstallationId.mockResolvedValue(null);
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({ webhookSecret: "solo-secret" }),
    } as any;

    await expect(resolveGitHubWebhookSecret({
      installation: {
        account: {},
      },
    }, {} as any, credentialResolver, makeDbMock([{ tenantId: "solo-tenant" }]))).resolves.toBe("solo-secret");

    expect(credentialResolver.resolve).toHaveBeenCalledWith("github", "solo-tenant");
  });

  it("does not guess when multiple GitHub tenants are configured", async () => {
    tenantContextState.findTenantIdByGitHubInstallationId.mockResolvedValue(null);
    const credentialResolver = {
      resolve: vi.fn().mockRejectedValue(new Error("not found")),
    } as any;

    await expect(resolveGitHubWebhookSecret({
      installation: {
        account: {},
      },
    }, {} as any, credentialResolver, makeDbMock([
      { tenantId: "tenant-a" },
      { tenantId: "tenant-b" },
    ]))).resolves.toBeNull();
  });
});
