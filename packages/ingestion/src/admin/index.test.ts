import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const staticState = vi.hoisted(() => ({
  registerAdminRoutes: vi.fn(),
}));

vi.mock("./routes.js", () => ({
  registerAdminRoutes: staticState.registerAdminRoutes,
}));

const { registerAdminPlugin } = await import("./index.js");

function createConfig(overrides: Record<string, unknown> = {}) {
  return {
    PORT: 3000,
    SERVICE_BASE_URL: "http://localhost:3000",
    NODE_ENV: "test",
    ADMIN_API_KEY: undefined,
    ADMIN_AUTH_MODE: "proxy_header",
    ADMIN_SESSION_SECRET: "test-session-secret-test-session-secret",
    ADMIN_PROXY_EMAIL_HEADER: "x-forwarded-email",
    ADMIN_PROXY_NAME_HEADER: "x-forwarded-name",
    ADMIN_PLATFORM_ADMIN_EMAILS: "admin@example.com",
    ...overrides,
  } as any;
}

function createDb() {
  const users = new Map<string, Record<string, unknown>>();

  return {
    select() {
      return {
        from(table?: object) {
          return {
            where() {
              return {
                orderBy: async () => {
                  if (table && users.size > 0) {
                    return [];
                  }
                  return [];
                },
                limit: async () => {
                  const [row] = users.values();
                  return row ? [row] : [];
                },
              };
            },
          };
        },
      };
    },
    insert() {
      return {
        values(value: Record<string, unknown>) {
          return {
            onConflictDoUpdate() {
              users.set(String(value.email), {
                id: "user-1",
                status: "active",
                ...value,
              });
              return Promise.resolve();
            },
          };
        },
      };
    },
    _users: users,
  } as any;
}

describe("registerAdminPlugin authentication", () => {
  beforeEach(() => {
    staticState.registerAdminRoutes.mockReset();
    staticState.registerAdminRoutes.mockImplementation((app: any) => {
      app.get("/api/admin/config", async () => ({ ok: true }));
      app.post("/api/admin/config", async () => ({ ok: true }));
      app.get("/api/admin/forbidden", async () => {
        const error = new Error("No tenant is available yet.") as Error & { statusCode?: number };
        error.statusCode = 403;
        throw error;
      });
    });
  });

  it("rejects unauthenticated admin API requests in proxy auth mode", async () => {
    const app = fastify();
    await registerAdminPlugin(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createDb(),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/config",
    });

    expect(response.statusCode).toBe(401);
  });

  it("mints a session cookie from trusted proxy headers", async () => {
    const app = fastify();
    await registerAdminPlugin(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createDb(),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/config",
      headers: {
        "x-forwarded-email": "admin@example.com",
        "x-forwarded-name": "Admin Operator",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["set-cookie"]).toBeTruthy();
  });

  it("accepts a follow-up request authenticated only by the session cookie", async () => {
    const app = fastify();
    await registerAdminPlugin(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createDb(),
    );

    const login = await app.inject({
      method: "GET",
      url: "/api/admin/config",
      headers: {
        "x-forwarded-email": "admin@example.com",
        "x-forwarded-name": "Admin Operator",
      },
    });

    const cookie = login.headers["set-cookie"];
    expect(cookie).toBeTruthy();

    const followUp = await app.inject({
      method: "GET",
      url: "/api/admin/config",
      headers: {
        cookie: Array.isArray(cookie) ? cookie.join("; ") : String(cookie),
      },
    });

    expect(followUp.statusCode).toBe(200);
  });

  it("blocks cross-site state-changing requests authenticated by admin session cookie", async () => {
    const app = fastify();
    await registerAdminPlugin(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createDb(),
    );

    const login = await app.inject({
      method: "GET",
      url: "/api/admin/config",
      headers: {
        "x-forwarded-email": "admin@example.com",
        "x-forwarded-name": "Admin Operator",
      },
    });

    const cookie = login.headers["set-cookie"];
    expect(cookie).toBeTruthy();

    const blocked = await app.inject({
      method: "POST",
      url: "/api/admin/config",
      headers: {
        cookie: Array.isArray(cookie) ? cookie.join("; ") : String(cookie),
        origin: "https://evil.example.com",
      },
    });

    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toEqual({ error: "Cross-site admin request blocked" });
  });

  it("preserves route-level admin status codes instead of masking them as 500s", async () => {
    const app = fastify();
    await registerAdminPlugin(
      app,
      createConfig({ ADMIN_AUTH_MODE: "disabled" }),
      {} as any,
      {} as any,
      createDb(),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/forbidden",
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      statusCode: 403,
      error: "Forbidden",
      message: "No tenant is available yet.",
    });
  });
});
