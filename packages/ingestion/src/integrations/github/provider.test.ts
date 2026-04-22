import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubProvider } from "./provider.js";

const authState = vi.hoisted(() => ({
  createAppAuth: vi.fn(),
}));

vi.mock("@octokit/auth-app", () => ({
  createAppAuth: authState.createAppAuth,
}));

function makeDbMock(installationId: number | null = 125774170) {
  return {
    select: vi.fn(() => {
      const builder: {
        from: ReturnType<typeof vi.fn>;
        where: ReturnType<typeof vi.fn>;
        limit: ReturnType<typeof vi.fn>;
      } = {
        from: vi.fn(() => builder),
        where: vi.fn(() => builder),
        limit: vi.fn().mockResolvedValue(
          installationId == null ? [] : [{ installationId }],
        ),
      };
      return builder;
    }),
    update: vi.fn(() => {
      const builder: {
        set: ReturnType<typeof vi.fn>;
        where: ReturnType<typeof vi.fn>;
      } = {
        set: vi.fn(() => builder),
        where: vi.fn().mockResolvedValue(undefined),
      };
      return builder;
    }),
  } as any;
}

describe("GitHubProvider.checkHealth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
  });

  it("returns healthy when GitHub accepts the authenticated app token", async () => {
    const auth = vi.fn().mockResolvedValue({ token: "app-token" });
    authState.createAppAuth.mockReturnValue(auth);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
    } as Response);

    const provider = new GitHubProvider({
      GITHUB_APP_ID: undefined,
      GITHUB_APP_PRIVATE_KEY_PATH: undefined,
    } as any, makeDbMock());
    provider.setCredentialResolver({
      resolve: vi.fn().mockResolvedValue({
        appId: "3451506",
        privateKey: "pem-data",
      }),
    } as any);

    await expect(provider.checkHealth("kc04")).resolves.toEqual(
      expect.objectContaining({
        healthy: true,
        message: "GitHub App ID 3451506 configured and installed (installation 125774170)",
        details: {
          appId: "3451506",
          apiStatus: 200,
          installationId: 125774170,
        },
      }),
    );

    expect(authState.createAppAuth).toHaveBeenCalledWith({
      appId: "3451506",
      privateKey: "pem-data",
    });
    expect(auth).toHaveBeenCalledWith({ type: "app" });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.github.com/app",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer app-token",
        }),
      }),
    );
  });

  it("fails closed when GitHub rejects the authenticated app token", async () => {
    const auth = vi.fn().mockResolvedValue({ token: "bad-token" });
    authState.createAppAuth.mockReturnValue(auth);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 401,
    } as Response);

    const provider = new GitHubProvider({
      GITHUB_APP_ID: undefined,
      GITHUB_APP_PRIVATE_KEY_PATH: undefined,
    } as any, makeDbMock());
    provider.setCredentialResolver({
      resolve: vi.fn().mockResolvedValue({
        appId: "3451506",
        privateKey: "pem-data",
      }),
    } as any);

    await expect(provider.checkHealth("kc04")).resolves.toEqual(
      expect.objectContaining({
        healthy: false,
        message: "GitHub app auth failed: API returned 401",
        details: {
          appId: "3451506",
          apiStatus: 401,
          installationId: 125774170,
        },
      }),
    );
  });

  it("fails closed when the private key is unavailable", async () => {
    const provider = new GitHubProvider({
      GITHUB_APP_ID: "3451506",
      GITHUB_APP_PRIVATE_KEY_PATH: undefined,
    } as any, makeDbMock());
    provider.setCredentialResolver({
      resolve: vi.fn().mockResolvedValue({
        appId: "3451506",
      }),
    } as any);

    await expect(provider.checkHealth("kc04")).resolves.toEqual(
      expect.objectContaining({
        healthy: false,
        message: "GitHub App private key is missing",
      }),
    );

    expect(authState.createAppAuth).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
