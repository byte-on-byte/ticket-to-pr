import fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const securityState = vi.hoisted(() => ({
  resolveAuthorizedTenantId: vi.fn(async (_request, _db, tenantId) => tenantId ?? "tenant-1"),
}));

vi.mock("../../admin/security.js", () => ({
  resolveAuthorizedTenantId: securityState.resolveAuthorizedTenantId,
}));

import { GChatProvider } from "./provider.js";

describe("GChatProvider draft routes", () => {
  let app: ReturnType<typeof fastify>;

  beforeEach(async () => {
    app = fastify();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  it("stores guided setup drafts without marking the integration configured", async () => {
    const provider = new GChatProvider({} as any, {} as any);
    const credentialResolver = {
      resolveStored: vi.fn().mockResolvedValue({
        googleAccessToken: "existing-access-token",
        webhookToken: "existing-webhook-token",
      }),
      store: vi.fn().mockResolvedValue(undefined),
    };
    provider.setCredentialResolver(credentialResolver as any);
    provider.registerRoutes(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/integrations/gchat/draft",
      payload: {
        tenantId: "tenant-1",
        mode: "guided",
        step: 3,
        gcpProjectId: "byteonbyte",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(credentialResolver.store).toHaveBeenCalledWith("gchat", "tenant-1", {
      googleAccessToken: "existing-access-token",
      webhookToken: "existing-webhook-token",
      draftMode: "guided",
      draftStep: "3",
      draftGcpProjectId: "byteonbyte",
      draftOauthClientId: "client-id",
      draftOauthClientSecret: "client-secret",
    });
    expect(response.json()).toEqual({
      success: true,
      draft: {
        mode: "guided",
        step: 3,
        gcpProjectId: "byteonbyte",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
      },
    });
  });

  it("loads persisted guided setup drafts", async () => {
    const provider = new GChatProvider({} as any, {} as any);
    const credentialResolver = {
      resolveStored: vi.fn().mockResolvedValue({
        draftMode: "guided",
        draftStep: "3",
        draftGcpProjectId: "byteonbyte",
        draftOauthClientId: "client-id",
        draftOauthClientSecret: "client-secret",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);
    provider.registerRoutes(app);

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/integrations/gchat/draft?tenantId=tenant-1",
    });

    expect(response.statusCode).toBe(200);
    expect(credentialResolver.resolveStored).toHaveBeenCalledWith("gchat", "tenant-1");
    expect(response.json()).toEqual({
      draft: {
        mode: "guided",
        step: 3,
        gcpProjectId: "byteonbyte",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
      },
    });
  });

  it("clears draft-only fields when oauth exchange succeeds", async () => {
    const provider = new GChatProvider({} as any, {} as any);
    const credentialResolver = {
      store: vi.fn().mockResolvedValue(undefined),
      resolveStored: vi.fn().mockResolvedValue({
        draftMode: "guided",
        draftStep: "4",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);
    provider.registerRoutes(app);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "access-token",
        refresh_token: "refresh-token",
      }),
    } as Response);

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/integrations/gchat/oauth/exchange",
      payload: {
        tenantId: "tenant-1",
        code: "auth-code",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
        redirectUri: "http://localhost:3000",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(global.fetch).toHaveBeenCalledWith(
      "https://oauth2.googleapis.com/token",
      expect.objectContaining({
        body: expect.stringContaining("redirect_uri=http%3A%2F%2Flocalhost%3A3000"),
      }),
    );
    expect(credentialResolver.store).toHaveBeenCalledWith("gchat", "tenant-1", {
      googleAccessToken: "access-token",
      oauthRefreshToken: "refresh-token",
      oauthClientId: "client-id",
      oauthClientSecret: "client-secret",
    });
  });

  it("preserves oauth credentials when gcp automation stores the service account", async () => {
    const provider = new GChatProvider(
      {
        SERVICE_BASE_URL: "http://localhost:3000",
      } as any,
      {} as any,
    );
    const credentialResolver = {
      resolveStored: vi.fn().mockResolvedValue({
        googleAccessToken: "access-token",
        oauthRefreshToken: "refresh-token",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
        webhookToken: "existing-webhook-token",
      }),
      googleAccessToken: "access-token",
      store: vi.fn().mockResolvedValue(undefined),
    };
    provider.setCredentialResolver(credentialResolver as any);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => "" })
      .mockResolvedValueOnce({ ok: true, text: async () => "" })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          email: "ticket-to-pr@test.iam.gserviceaccount.com",
          uniqueId: "12345",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          privateKeyData: Buffer.from(
            JSON.stringify({
              project_id: "byteonbyte",
              client_email: "ticket-to-pr@test.iam.gserviceaccount.com",
              private_key: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
            }),
          ).toString("base64"),
        }),
      });
    global.fetch = fetchMock as any;

    const result = await (provider as any).automateGcpSetup(
      "access-token",
      "byteonbyte",
      "tenant-1",
      { info() {}, warn() {}, error() {} } as any,
    );

    expect(result.success).toBe(true);
    expect(credentialResolver.store).toHaveBeenCalledWith(
      "gchat",
      "tenant-1",
      expect.objectContaining({
        googleAccessToken: "access-token",
        oauthRefreshToken: "refresh-token",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
        serviceAccountKey: expect.any(String),
        gcpProjectId: "byteonbyte",
        serviceAccountEmail: "ticket-to-pr@test.iam.gserviceaccount.com",
      }),
    );
  });

  it("reports when thread-history auth is still missing", async () => {
    const provider = new GChatProvider({} as any, {} as any);
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({
        serviceAccountKey: JSON.stringify({
          project_id: "byteonbyte",
          client_email: "ticket-to-pr@test.iam.gserviceaccount.com",
          private_key: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        }),
        webhookToken: "token",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);

    const health = await provider.checkHealth("tenant-1");

    expect(health.healthy).toBe(true);
    expect(health.message).toContain("thread history reads need Google user auth");
    expect(health.details).toEqual(
      expect.objectContaining({
        projectId: "byteonbyte",
        threadHistoryEnabled: false,
        threadHistoryMode: "none",
      }),
    );
  });

  it("keeps an existing refresh token when a repeat oauth exchange only returns an access token", async () => {
    const provider = new GChatProvider({} as any, {} as any);
    const credentialResolver = {
      store: vi.fn().mockResolvedValue(undefined),
      resolveStored: vi.fn().mockResolvedValue({
        oauthRefreshToken: "existing-refresh-token",
        webhookToken: "existing-webhook-token",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);
    provider.registerRoutes(app);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "new-access-token",
      }),
    } as Response);

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/integrations/gchat/oauth/exchange",
      payload: {
        tenantId: "tenant-1",
        code: "auth-code",
        oauthClientId: "client-id",
        oauthClientSecret: "client-secret",
        redirectUri: "http://localhost:3000",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(credentialResolver.store).toHaveBeenCalledWith("gchat", "tenant-1", {
      googleAccessToken: "new-access-token",
      oauthRefreshToken: "existing-refresh-token",
      oauthClientId: "client-id",
      oauthClientSecret: "client-secret",
      webhookToken: "existing-webhook-token",
    });
  });

  it("starts a same-tab OAuth fallback flow with a stored draft", async () => {
    const insertValues = vi.fn().mockResolvedValue(undefined);
    const provider = new GChatProvider(
      {
        SERVICE_BASE_URL: "http://localhost:3000",
      } as any,
      {
        insert: vi.fn(() => ({
          values: insertValues,
        })),
      } as any,
    );
    const credentialResolver = {
      resolveStored: vi.fn().mockResolvedValue({
        draftOauthClientId: "client-id",
        draftOauthClientSecret: "client-secret",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);
    provider.registerRoutes(app);

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/integrations/gchat/oauth/start?tenantId=tenant-1",
    });

    expect(response.statusCode).toBe(302);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: "gchat",
        tenantId: "tenant-1",
        redirectUri: "http://localhost:3000/api/admin/integrations/gchat/oauth/callback",
      }),
    );
    expect(response.headers.location).toContain("https://accounts.google.com/o/oauth2/v2/auth");
    expect(response.headers.location).toContain("client_id=client-id");
    expect(response.headers.location).toContain(
      encodeURIComponent("http://localhost:3000/api/admin/integrations/gchat/oauth/callback"),
    );
  });

  it("reports temporary thread-history access when only a user access token is stored", async () => {
    const provider = new GChatProvider({} as any, {} as any);
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({
        serviceAccountKey: JSON.stringify({
          project_id: "byteonbyte",
          client_email: "ticket-to-pr@test.iam.gserviceaccount.com",
          private_key: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
        }),
        webhookToken: "token",
        googleAccessToken: "short-lived-token",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);

    const health = await provider.checkHealth("tenant-1");

    expect(health.healthy).toBe(true);
    expect(health.message).toContain("temporary Google thread-read access");
    expect(health.details).toEqual(
      expect.objectContaining({
        threadHistoryEnabled: true,
        threadHistoryMode: "session",
      }),
    );
  });
});
