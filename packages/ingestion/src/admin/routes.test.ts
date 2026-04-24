import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentRuns,
  agentSessions,
  environmentConfigs,
  repoProfiles,
  tenantRuntimeProfiles,
  tickets,
  workflowArtifacts,
  workflowEvents,
} from "../db/schema.js";
import {
  CredentialStoreUnavailableError,
  StoredCredentialsError,
} from "../services/credential-resolver.js";
import { buildRepoSyncJobId } from "../queue/repo-sync-producer.js";

const redisFactoryState = vi.hoisted(() => ({
  queue: [] as any[],
}));

vi.mock("ioredis", () => ({
  default: class MockRedis {
    private impl: any;

    constructor() {
      const next = redisFactoryState.queue.shift();
      if (!next) {
        throw new Error("No Redis mock configured for test");
      }
      this.impl = next;
    }

    lrange(key: string, start: number, stop: number) {
      return this.impl.lrange(key, start, stop);
    }

    subscribe(channel: string) {
      return this.impl.subscribe(channel);
    }

    on(event: "message", handler: (channel: string, message: string) => void) {
      return this.impl.on(event, handler);
    }

    unsubscribe() {
      return this.impl.unsubscribe();
    }

    quit() {
      return this.impl.quit();
    }
  },
}));

const { registerAdminRoutes } = await import("./routes.js");

function createConfig(overrides: Record<string, unknown> = {}) {
  return {
    SERVICE_BASE_URL: "http://localhost:3000",
    PORT: 3000,
    CODEX_HOME_TEMPLATE: "",
    ENABLE_PHASE1_RUNTIME_V2: false,
    ENABLE_CODEX_ONLY_ONBOARDING_V1: false,
    ...overrides,
  } as any;
}

function createStubDb(profileRows: unknown[] = []) {
  return {
    select(_selection?: unknown) {
      return {
        from(_table?: unknown) {
          return {
            where(_condition?: unknown) {
              return {
                limit: async () => profileRows,
                orderBy: async () => profileRows,
              };
            },
          };
        },
      };
    },
  } as any;
}

function toRowKey(columnName: string) {
  return columnName.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function isQueryChunk(value: unknown): value is { queryChunks: unknown[] } {
  return !!value && typeof value === "object" && Array.isArray((value as { queryChunks?: unknown[] }).queryChunks);
}

function isColumnRef(value: unknown): value is { name: string } {
  return !!value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string";
}

function isSqlEqualsChunk(value: unknown) {
  return !!value
    && typeof value === "object"
    && Array.isArray((value as { value?: unknown[] }).value)
    && (value as { value: unknown[] }).value.join("") === " = ";
}

function isSqlInChunk(value: unknown) {
  return !!value
    && typeof value === "object"
    && Array.isArray((value as { value?: unknown[] }).value)
    && (value as { value: unknown[] }).value.join("") === " in ";
}

function isSqlParam(value: unknown): value is { value: unknown } {
  return !!value && typeof value === "object" && "value" in (value as Record<string, unknown>);
}

function extractParamArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (isSqlParam(entry)) {
      return [entry.value];
    }

    if (Array.isArray(entry)) {
      return entry
        .filter(isSqlParam)
        .map((param) => param.value);
    }

    return [];
  });
}

function extractFilters(condition: unknown): Array<
  | { key: string; op: "eq"; value: unknown }
  | { key: string; op: "in"; values: unknown[] }
> {
  if (!isQueryChunk(condition)) {
    return [];
  }

  const filters: Array<
    | { key: string; op: "eq"; value: unknown }
    | { key: string; op: "in"; values: unknown[] }
  > = [];
  for (let index = 0; index < condition.queryChunks.length; index += 1) {
    const chunk = condition.queryChunks[index];
    filters.push(...extractFilters(chunk));

    const maybeColumn = condition.queryChunks[index];
    const maybeOperator = condition.queryChunks[index + 1];
    const maybeParam = condition.queryChunks[index + 2];
    if (isColumnRef(maybeColumn) && isSqlEqualsChunk(maybeOperator) && isSqlParam(maybeParam)) {
      filters.push({
        key: toRowKey(maybeColumn.name),
        op: "eq",
        value: maybeParam.value,
      });
    }

    if (isColumnRef(maybeColumn) && isSqlInChunk(maybeOperator) && Array.isArray(maybeParam)) {
      filters.push({
        key: toRowKey(maybeColumn.name),
        op: "in",
        values: extractParamArray(maybeParam),
      });
    }
  }

  return filters;
}

function applyCondition<T extends Record<string, unknown>>(rows: T[], condition?: unknown) {
  const filters = extractFilters(condition);
  if (filters.length === 0) {
    return rows;
  }

  return rows.filter((row) => filters.every((filter) => {
    if (filter.op === "eq") {
      return row[filter.key] === filter.value;
    }

    return filter.values.includes(row[filter.key]);
  }));
}

function createRouteDb(rowsByTable = new Map<object, unknown[]>()) {
  function buildQuery(rows: Array<Record<string, unknown>>) {
    const nextRows = [...rows];
    return {
      where(condition?: unknown) {
        return buildQuery(applyCondition(nextRows, condition));
      },
      limit(count = nextRows.length) {
        return buildQuery(nextRows.slice(0, count));
      },
      offset(count = 0) {
        return buildQuery(nextRows.slice(count));
      },
      orderBy() {
        return buildQuery(nextRows);
      },
      then<TResult1 = Array<Record<string, unknown>>, TResult2 = never>(
        onfulfilled?: ((value: Array<Record<string, unknown>>) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve(nextRows).then(onfulfilled, onrejected);
      },
    };
  }

  return {
    select(_selection?: unknown) {
      return {
        from(table?: object) {
          const rows = [...(rowsByTable.get(table ?? {}) ?? [])] as Array<Record<string, unknown>>;
          return buildQuery(rows);
        },
      };
    },
    insert(table?: object) {
      return {
        values(values: Record<string, unknown>) {
          return {
            returning: async () => {
              const rows = rowsByTable.get(table ?? {}) ?? [];
              const inserted = {
                id: "runtime-profile-id",
                createdAt: new Date("2026-04-20T10:00:00.000Z"),
                updatedAt: new Date("2026-04-20T10:00:00.000Z"),
                ...values,
              };
              rowsByTable.set(table ?? {}, [...rows, inserted]);
              return [inserted];
            },
          };
        },
      };
    },
    update(table?: object) {
      return {
        set(values: Record<string, unknown>) {
          return {
            where(condition?: unknown) {
              const rows = [...(rowsByTable.get(table ?? {}) ?? [])] as Array<Record<string, unknown>>;
              const filtered = applyCondition(rows, condition);
              if (filtered.length > 0) {
                const updatedRows = rows.map((row) => (
                  filtered.includes(row)
                    ? { ...row, ...values }
                    : row
                ));
                rowsByTable.set(table ?? {}, updatedRows);
              }

              return {
                returning: async () => {
                  const updatedRows = [...(rowsByTable.get(table ?? {}) ?? [])] as Array<Record<string, unknown>>;
                  if (filtered.length === 0) {
                    return [];
                  }
                  return updatedRows.filter((row) => filtered.some((match) => match.id === row.id));
                },
              };
            },
          };
        },
      };
    },
  } as any;
}

function createRedisPair(config: {
  history: string[];
  liveDuringReplay?: string[];
}) {
  let onMessage: ((channel: string, message: string) => void) | undefined;
  const sub = {
    async subscribe(_channel: string) {
      return 1;
    },
    on(_event: "message", handler: (channel: string, message: string) => void) {
      onMessage = handler;
      return sub;
    },
    async unsubscribe() {
      return;
    },
    async quit() {
      return;
    },
  };
  const reader = {
    async lrange(_key: string, _start: number, _stop: number) {
      for (const message of config.liveDuringReplay ?? []) {
        onMessage?.("mock-channel", message);
      }
      return config.history;
    },
    async subscribe() {
      return 1;
    },
    on() {
      return reader;
    },
    async unsubscribe() {
      return;
    },
    async quit() {
      return;
    },
  };

  return { sub, reader };
}

function createAdminApp() {
  const app = fastify();
  app.addHook("onRequest", async (request) => {
    request.adminActor = {
      id: "test-admin",
      email: "admin@example.com",
      displayName: "Test Admin",
      isPlatformAdmin: false,
      tenantRoles: [{ tenantId: "acme", role: "tenant_admin" }],
      authSource: "session",
    };
  });
  return app;
}

function createPlatformAdminApp() {
  const app = fastify();
  app.addHook("onRequest", async (request) => {
    request.adminActor = {
      id: "platform-admin",
      email: "platform-admin@example.com",
      displayName: "Platform Admin",
      isPlatformAdmin: true,
      tenantRoles: [],
      authSource: "session",
    };
  });
  return app;
}

beforeEach(() => {
  redisFactoryState.queue.length = 0;
});

describe("registerAdminRoutes runtime endpoints", () => {
  it("publishes explicit feature flags for the admin UI", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({
        ENABLE_PHASE1_RUNTIME_V2: true,
        ENABLE_CODEX_ONLY_ONBOARDING_V1: true,
      }),
      {} as any,
      {} as any,
      createStubDb(),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/config",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({
      serviceBaseUrl: "http://localhost:3000",
      featureFlags: {
        phase1RuntimeV2: true,
        codexOnlyOnboardingV1: true,
      },
      actor: expect.objectContaining({
        email: "admin@example.com",
        isPlatformAdmin: false,
      }),
      tenantScope: {
        selectedTenantId: "acme",
        accessibleTenantIds: ["acme"],
      },
    }));
  });

  it("keeps bootstrap admin routes readable before the first tenant exists", async () => {
    const registry = {
      getAllStatuses: vi.fn().mockResolvedValue([]),
    } as any;

    const app = createPlatformAdminApp();
    registerAdminRoutes(
      app,
      createConfig({
        ENABLE_PHASE1_RUNTIME_V2: true,
      }),
      registry,
      {} as any,
      createRouteDb(new Map()),
    );

    const [configResponse, integrationsResponse, setupResponse, runtimeProfilesResponse, codingAgentResponse, environmentsResponse, reposResponse, githubManageUrlResponse] = await Promise.all([
      app.inject({ method: "GET", url: "/api/admin/config" }),
      app.inject({ method: "GET", url: "/api/admin/integrations" }),
      app.inject({ method: "GET", url: "/api/admin/setup-progress" }),
      app.inject({ method: "GET", url: "/api/admin/runtime/profiles" }),
      app.inject({ method: "GET", url: "/api/admin/coding-agent" }),
      app.inject({ method: "GET", url: "/api/admin/environments" }),
      app.inject({ method: "GET", url: "/api/admin/repos" }),
      app.inject({ method: "GET", url: "/api/admin/repos/github-manage-url" }),
    ]);

    expect(configResponse.statusCode).toBe(200);
    expect(configResponse.json()).toEqual(expect.objectContaining({
      tenantScope: {
        selectedTenantId: null,
        accessibleTenantIds: [],
      },
    }));

    expect(integrationsResponse.statusCode).toBe(200);
    expect(setupResponse.statusCode).toBe(200);
    expect(runtimeProfilesResponse.statusCode).toBe(200);
    expect(runtimeProfilesResponse.json()).toEqual([]);
    expect(codingAgentResponse.statusCode).toBe(200);
    expect(codingAgentResponse.json()).toEqual({ activeCodingAgent: null });
    expect(environmentsResponse.statusCode).toBe(200);
    expect(environmentsResponse.json()).toEqual([]);
    expect(reposResponse.statusCode).toBe(200);
    expect(reposResponse.json()).toEqual({
      repos: [],
      filteredCount: 0,
      totalCount: 0,
      activeCount: 0,
      selectedCount: 0,
      profiledCount: 0,
    });
    expect(githubManageUrlResponse.statusCode).toBe(200);
    expect(githubManageUrlResponse.json()).toEqual({ url: null });
    expect(registry.getAllStatuses).toHaveBeenCalled();
  });

  it("serves runtime catalog from the configured codex home template", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
    const managedHome = mkdtempSync(join(tmpdir(), "codex-managed-home-"));
    const skillDir = join(codexHome, "skills", "using-superpowers");
    const invalidSkillDir = join(codexHome, "skills", "notes");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(invalidSkillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );
    writeFileSync(
      join(codexHome, "config.toml"),
      '[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp"]\n',
      "utf8",
    );

    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ CODEX_HOME_TEMPLATE: codexHome, CODEX_BUNDLE_HOME: managedHome }),
      {} as any,
      {} as any,
      createStubDb(),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/runtime/catalog",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({
      runtimeFamily: "codex",
      skills: expect.arrayContaining([
        expect.objectContaining({ slug: "using-superpowers", name: "using-superpowers" }),
      ]),
      mcpServers: expect.arrayContaining([
        expect.objectContaining({ slug: "openaiDeveloperDocs", kind: "mcp_server" }),
      ]),
    }));
  });

  it("serves normalized runtime profiles for the requested tenant", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createStubDb([
        {
          id: "profile-1",
          tenantId: "acme",
          profileKey: "default",
          description: null,
          isDefault: true,
          isActive: true,
          content: {
            model: "gpt-5-codex",
            skillBundles: ["using-superpowers"],
          },
        },
      ]),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/runtime/profiles?tenantId=acme",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      expect.objectContaining({
        tenantId: "acme",
        profileKey: "default",
        content: {
          runtimeFamily: "codex",
          model: "gpt-5-codex",
          skillBundles: ["using-superpowers"],
          mcpServers: [],
        },
      }),
    ]);
  });

  it("creates and updates runtime profiles for the tenant", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-runtime-profiles-"));
    const skillDir = join(codexHome, "skills", "using-superpowers");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );
    const rowsByTable = new Map<object, unknown[]>([
      [
        tenantRuntimeProfiles,
        [
          {
            id: "runtime-profile-1",
            tenantId: "acme",
            profileKey: "default",
            description: "Default profile",
            isDefault: true,
            isActive: true,
            content: {
              model: "gpt-5-codex",
            },
            createdAt: new Date("2026-04-20T10:00:00.000Z"),
            updatedAt: new Date("2026-04-20T10:00:00.000Z"),
          },
        ],
      ],
    ]);
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ CODEX_HOME_TEMPLATE: codexHome }),
      {} as any,
      {} as any,
      createRouteDb(rowsByTable),
    );

    const created = await app.inject({
      method: "POST",
      url: "/api/admin/runtime/profiles",
      payload: {
        tenantId: "acme",
        profileKey: "exploratory",
        description: "Exploratory profile",
        isDefault: false,
        content: {
          model: "gpt-5-codex",
          skillBundles: ["using-superpowers"],
        },
      },
    });

    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual(
      expect.objectContaining({
        tenantId: "acme",
        profileKey: "exploratory",
        content: {
          runtimeFamily: "codex",
          model: "gpt-5-codex",
          skillBundles: ["using-superpowers"],
          mcpServers: [],
        },
      }),
    );

    const updated = await app.inject({
      method: "PUT",
      url: "/api/admin/runtime/profiles/runtime-profile-1",
      payload: {
        tenantId: "acme",
        description: "Default profile updated",
        isDefault: true,
        content: {
          model: "gpt-5-codex",
          mcpServers: ["playwright"],
        },
      },
    });

    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual(
      expect.objectContaining({
        id: "runtime-profile-1",
        description: "Default profile updated",
        isDefault: true,
        content: {
          runtimeFamily: "codex",
          model: "gpt-5-codex",
          skillBundles: [],
          mcpServers: ["playwright"],
        },
      }),
    );
  });

  it("promotes selected runtime bundles into the managed bundle home when creating a profile", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-runtime-promote-"));
    const managedHome = mkdtempSync(join(tmpdir(), "codex-managed-runtime-promote-"));
    const skillDir = join(codexHome, "skills", "karpathy-guidelines");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: karpathy-guidelines\ndescription: Behavioral guardrails\n---\n",
      "utf8",
    );

    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ CODEX_HOME_TEMPLATE: codexHome, CODEX_BUNDLE_HOME: managedHome }),
      {} as any,
      {} as any,
      createRouteDb(),
    );

    const created = await app.inject({
      method: "POST",
      url: "/api/admin/runtime/profiles",
      payload: {
        tenantId: "acme",
        profileKey: "default",
        content: {
          model: "gpt-5-codex",
          skillBundles: ["karpathy-guidelines"],
        },
      },
    });

    expect(created.statusCode).toBe(201);
    expect(
      existsSync(join(managedHome, "skills", "karpathy-guidelines", "SKILL.md")),
    ).toBe(true);
  });

  it("creates a custom skill directly from the admin API", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-managed-inline-skill-"));
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ CODEX_BUNDLE_HOME: managedHome }),
      {} as any,
      {} as any,
      createRouteDb(),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/runtime/skills/create",
      payload: {
        tenantId: "acme",
        slug: "incident-triage",
        displayName: "Incident Triage",
        description: "Guide Codex through triage",
        instructions: "Review logs, identify likely owners, and summarize next steps.",
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(
      expect.objectContaining({
        slug: "incident-triage",
        name: "Incident Triage",
        source: "custom",
        installState: "installed",
      }),
    );
    expect(
      readFileSync(join(managedHome, "skills", "incident-triage", "SKILL.md"), "utf8"),
    ).toContain("Guide Codex through triage");
  });

  it("rejects blank runtime profile keys on create and update", async () => {
    const rowsByTable = new Map<object, unknown[]>([
      [
        tenantRuntimeProfiles,
        [
          {
            id: "runtime-profile-1",
            tenantId: "acme",
            profileKey: "default",
            description: "Default profile",
            isDefault: true,
            isActive: true,
            content: { model: "gpt-5-codex" },
          },
        ],
      ],
    ]);
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(rowsByTable),
    );

    const created = await app.inject({
      method: "POST",
      url: "/api/admin/runtime/profiles",
      payload: {
        tenantId: "acme",
        profileKey: "   ",
        content: { model: "gpt-5-codex" },
      },
    });

    expect(created.statusCode).toBe(400);
    expect(created.json()).toEqual({ error: "profileKey is required" });

    const updated = await app.inject({
      method: "PUT",
      url: "/api/admin/runtime/profiles/runtime-profile-1",
      payload: {
        tenantId: "acme",
        profileKey: "   ",
        content: { model: "gpt-5-codex" },
      },
    });

    expect(updated.statusCode).toBe(400);
    expect(updated.json()).toEqual({ error: "profileKey is required" });
  });

  it("does not clear another tenant default when the profile id is out of scope", async () => {
    const rowsByTable = new Map<object, unknown[]>([
      [
        tenantRuntimeProfiles,
        [
          {
            id: "acme-default",
            tenantId: "acme",
            profileKey: "default",
            description: "Tenant A default",
            isDefault: true,
            isActive: true,
            content: { model: "gpt-5-codex" },
          },
          {
            id: "tenant-b-profile",
            tenantId: "tenant-b",
            profileKey: "default",
            description: "Tenant B default",
            isDefault: true,
            isActive: true,
            content: { model: "gpt-5-codex" },
          },
        ],
      ],
    ]);
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(rowsByTable),
    );

    const response = await app.inject({
      method: "PUT",
      url: "/api/admin/runtime/profiles/tenant-b-profile",
      payload: {
        tenantId: "acme",
        isDefault: true,
        content: { model: "gpt-5-codex" },
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Runtime profile not found" });
    expect(rowsByTable.get(tenantRuntimeProfiles)).toEqual([
      expect.objectContaining({ id: "acme-default", tenantId: "acme", isDefault: true }),
      expect.objectContaining({ id: "tenant-b-profile", tenantId: "tenant-b", isDefault: true }),
    ]);
  });

  it("includes projected durable run detail on the job detail endpoint", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(
        new Map<object, unknown[]>([
          [
            tickets,
            [
              {
                id: "ticket-1",
                title: "Broken job",
                description: "Something failed",
                thread: [
                  {
                    author: "Karan",
                    body: "Something failed\n[Attachment: logs.txt (text/plain)]",
                    timestamp: "2026-04-20T09:58:00.000Z",
                  },
                ],
              },
            ],
          ],
          [
            agentRuns,
            [
              {
                id: "run-1",
                ticketId: "ticket-1",
                completedAt: new Date("2026-04-20T10:00:00.000Z"),
              },
            ],
          ],
          [
            agentSessions,
            [
              {
                id: "session-1",
                ticketId: "ticket-1",
                createdAt: new Date("2026-04-20T09:00:00.000Z"),
              },
            ],
          ],
          [
            workflowEvents,
            [
              {
                runId: "run-1",
                sequence: 2,
                eventType: "turn.started",
                payload: { turn_id: "t1" },
              },
              {
                runId: "run-1",
                sequence: 1,
                eventType: "thread.started",
                payload: {},
              },
            ],
          ],
          [
            workflowArtifacts,
            [
              {
                runId: "run-1",
                artifactKey: "codex-output",
                artifactType: "transcript",
                path: "/tmp/codex-output.jsonl",
                createdAt: new Date("2026-04-20T10:00:01.000Z"),
              },
            ],
          ],
        ]),
      ),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/jobs/ticket-1/detail",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(
      expect.objectContaining({
        ticket: expect.objectContaining({
          thread: [
            {
              author: "Karan",
              body: "Something failed\n[Attachment: logs.txt (text/plain)]",
              timestamp: "2026-04-20T09:58:00.000Z",
            },
          ],
        }),
        runProjections: {
          "run-1": {
            timeline: [
              {
                id: 1,
                label: "thread.started",
                family: "unknown",
                createdAt: null,
                sessionId: null,
                summary: "Codex thread started",
                payload: {},
              },
              {
                id: 2,
                label: "turn.started",
                family: "unknown",
                createdAt: null,
                sessionId: null,
                summary: "Turn started (t1)",
                payload: { turn_id: "t1" },
              },
            ],
            commands: [],
            artifacts: [
              {
                key: "codex-output",
                kind: "transcript",
                path: "/tmp/codex-output.jsonl",
              },
            ],
            transcript: [
              {
                id: "thread:1",
                sequence: 1,
                kind: "system",
                label: "Thread",
                body: "Codex thread started",
                createdAt: null,
                command: null,
                toolName: null,
                status: null,
                exitCode: null,
                output: null,
              },
              {
                id: "turn:2",
                sequence: 2,
                kind: "system",
                label: "Turn",
                body: "Turn started",
                createdAt: null,
                command: null,
                toolName: null,
                status: null,
                exitCode: null,
                output: null,
              },
            ],
          },
        },
      }),
    );
  });

  it("adds a runtime-profile onboarding step when phase1 runtime is enabled", async () => {
    const rowsByTable = new Map<object, unknown[]>([
      [
        tenantRuntimeProfiles,
        [
          {
            id: "profile-1",
            tenantId: "acme",
            profileKey: "default",
            isDefault: true,
            isActive: true,
            content: { model: "gpt-5-codex" },
          },
        ],
      ],
    ]);
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ ENABLE_PHASE1_RUNTIME_V2: true }),
      {
        async getAllStatuses() {
          return [
            { id: "github", status: "connected", manifest: { category: "output" } },
            { id: "codex", status: "connected", manifest: { category: "coding_agent" } },
            { id: "slack", status: "connected", manifest: { category: "source" } },
          ];
        },
      } as any,
      {} as any,
      createRouteDb(rowsByTable),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/setup-progress",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      steps: [
        { key: "github", label: "Connect GitHub App", done: true, tab: "github" },
        { key: "runtime", label: "Choose Codex skills & MCPs", done: true, tab: "agents" },
        { key: "agent", label: "Configure a coding agent", done: true, tab: "agents" },
        { key: "webhook", label: "Connect a ticket source", done: true, tab: "webhooks" },
      ],
      completed: 4,
      total: 4,
    });
  });

  it("updates repo selection and only queues indexing for accessible repos", async () => {
    const rowsByTable = new Map<object, unknown[]>([
      [
        repoProfiles,
        [
          {
            id: "repo-1",
            tenantId: "acme",
            repoFullName: "acme/web",
            defaultBranch: "main",
            isActive: true,
            isSelected: false,
            createdAt: new Date("2026-04-20T10:00:00.000Z"),
            updatedAt: new Date("2026-04-20T10:00:00.000Z"),
          },
          {
            id: "repo-2",
            tenantId: "acme",
            repoFullName: "acme/docs",
            defaultBranch: "main",
            isActive: false,
            isSelected: false,
            createdAt: new Date("2026-04-20T10:00:00.000Z"),
            updatedAt: new Date("2026-04-20T10:00:00.000Z"),
          },
        ],
      ],
    ]);
    const queueCalls: Array<{ name: string; payload: unknown; options: unknown }> = [];
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(rowsByTable),
      {
        async add(name: string, payload: unknown, options: unknown) {
          queueCalls.push({ name, payload, options });
          return { id: "repo-sync-job-1" };
        },
      } as any,
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/repos/selection",
      payload: {
        repoIds: ["repo-1", "repo-2"],
        isSelected: true,
        profileSelected: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      updatedCount: 2,
      isSelected: true,
      profileQueued: true,
      repos: [
        { id: "repo-1", repoFullName: "acme/web", defaultBranch: "main" },
        { id: "repo-2", repoFullName: "acme/docs", defaultBranch: "main" },
      ],
    });

    expect(queueCalls).toEqual([
      {
        name: "sync",
        payload: {
          tenantId: "acme",
          trigger: "admin.repo_selection",
          repos: [
            {
              fullName: "acme/web",
              defaultBranch: "main",
              action: "selected",
            },
          ],
          enqueuedAt: expect.any(String),
        },
        options: {
          jobId: buildRepoSyncJobId("acme", "acme/web"),
        },
      },
    ]);

    expect(rowsByTable.get(repoProfiles)).toEqual([
      expect.objectContaining({ id: "repo-1", isSelected: true }),
      expect.objectContaining({ id: "repo-2", isSelected: true }),
    ]);
  });

  it("returns artifact content for durable run artifacts", async () => {
    const app = createAdminApp();
    const artifactDir = mkdtempSync(join(tmpdir(), "ttpr-artifact-"));
    const artifactPath = join(artifactDir, "codex-output.jsonl");
    writeFileSync(artifactPath, '{"type":"turn.started"}\n', "utf8");

    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(
        new Map([
          [
            agentRuns,
            [
              {
                id: "run-1",
                ticketId: "ticket-1",
                tenantId: "acme",
              },
            ],
          ],
          [
            workflowArtifacts,
            [
              {
                runId: "run-1",
                artifactKey: "codex-output",
                artifactType: "jsonl",
                contentType: "application/x-ndjson",
                path: artifactPath,
                sizeBytes: 24,
              },
            ],
          ],
        ]),
      ),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/runs/run-1/artifacts/codex-output",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(
      expect.objectContaining({
        artifactKey: "codex-output",
        artifactType: "jsonl",
        contentType: "application/x-ndjson",
        content: '{"type":"turn.started"}\n',
        truncated: false,
      }),
    );
  });

  it("buffers ticket SSE messages that arrive during history replay and flushes them once", async () => {
    const app = createAdminApp();
    const { sub, reader } = createRedisPair({
      history: [
        JSON.stringify({ type: "chunk", seq: 1, text: "history" }),
      ],
      liveDuringReplay: [
        JSON.stringify({ type: "chunk", seq: 1, text: "history-duplicate" }),
        JSON.stringify({ type: "done", seq: 2 }),
      ],
    });
    redisFactoryState.queue.push(sub, reader);

    registerAdminRoutes(
      app,
      createConfig({ REDIS_HOST: "localhost", REDIS_PORT: 6379 }),
      {} as any,
      {} as any,
        createRouteDb(
          new Map<object, unknown[]>([
            [tickets, [{ id: "ticket-1", title: "Ticket", description: "Desc" }]],
            [agentRuns, []],
            [agentSessions, [{ id: "session-1", ticketId: "ticket-1", status: "running", createdAt: new Date("2026-04-20T10:00:00.000Z") }]],
          ]),
        ),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/tickets/ticket-1/stream",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('data: {"type":"chunk","seq":1,"text":"history"}');
    expect(response.body).toContain('data: {"type":"done","seq":2}');
    expect(response.body.match(/"seq":1/g)).toHaveLength(1);
  });

  it("buffers session SSE messages that arrive during history replay and preserves synthetic done for terminal sessions", async () => {
    const app = createAdminApp();
    const { sub, reader } = createRedisPair({
      history: [
        JSON.stringify({ type: "chunk", seq: 1, text: "history" }),
      ],
      liveDuringReplay: [
        JSON.stringify({ type: "chunk", seq: 1, text: "history-duplicate" }),
      ],
    });
    redisFactoryState.queue.push(sub, reader);

    registerAdminRoutes(
      app,
      createConfig({ REDIS_HOST: "localhost", REDIS_PORT: 6379 }),
      {} as any,
      {} as any,
        createRouteDb(
          new Map<object, unknown[]>([
            [agentSessions, [{ id: "session-1", ticketId: "ticket-1", status: "completed", createdAt: new Date("2026-04-20T10:00:00.000Z") }]],
          ]),
        ),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/sessions/session-1/stream",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('data: {"type":"chunk","seq":1,"text":"history"}');
    expect(response.body).toContain('data: {"type":"done","seq":-1}');
    expect(response.body.match(/"seq":1/g)).toHaveLength(1);
  });

  it("returns a conflict when active coding-agent selection hits unreadable stored credentials", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {
        hasCredentials: vi.fn().mockRejectedValue(
          new StoredCredentialsError(
            "Stored credentials are unreadable. Reconfigure the integration.",
            { integrationId: "codex", tenantId: "acme" },
          ),
        ),
      } as any,
      createRouteDb(),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/coding-agent",
      payload: {
        tenantId: "acme",
        agentId: "codex",
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Stored credentials are unreadable. Reconfigure the integration.",
      code: "stored_credentials_unreadable",
    });
  });

  it("returns service unavailable when the credential store cannot be read", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {
        hasCredentials: vi.fn().mockRejectedValue(
          new CredentialStoreUnavailableError(
            "Stored credentials could not be loaded. Check database connectivity.",
          ),
        ),
      } as any,
      createRouteDb(),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/coding-agent",
      payload: {
        tenantId: "acme",
        agentId: "codex",
      },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: "Stored credentials could not be loaded. Check database connectivity.",
      code: "credential_store_unavailable",
    });
  });

  it("tests local environments without external dependencies", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(
        new Map<object, unknown[]>([
          [
            environmentConfigs,
            [
              {
                id: "env-local",
                backend: "local",
                config: {},
              },
            ],
          ],
        ]),
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/environments/env-local/test",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      message: "Local environment is always available",
    });
  });

  it("reports missing SSH host configuration in environment tests", async () => {
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(
        new Map<object, unknown[]>([
          [
            environmentConfigs,
            [
              {
                id: "env-ssh",
                backend: "ssh",
                config: {},
              },
            ],
          ],
        ]),
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/environments/env-ssh/test",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: false,
      message: "No host configured",
    });
  });

  it("validates E2B API keys through the environment test endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig(),
      {} as any,
      {} as any,
      createRouteDb(
        new Map<object, unknown[]>([
          [
            environmentConfigs,
            [
              {
                id: "env-e2b",
                backend: "e2b",
                config: { api_key: "e2b_test_key" },
              },
            ],
          ],
        ]),
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/admin/environments/env-e2b/test",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      message: "E2B API key is valid",
    });
    expect(fetchMock).toHaveBeenCalledWith("https://api.e2b.dev/sandboxes", {
      method: "GET",
      headers: { "X-API-Key": "e2b_test_key" },
    });
    vi.unstubAllGlobals();
  });

  it("stores environment secrets separately from public config and redacts them in responses", async () => {
    const rowsByTable = new Map<object, unknown[]>();
    const db = createRouteDb(rowsByTable);
    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ ENCRYPTION_KEY: "1".repeat(64) }),
      {} as any,
      {} as any,
      db,
    );

    const createResponse = await app.inject({
      method: "POST",
      url: "/api/admin/environments",
      payload: {
        tenantId: "acme",
        backend: "e2b",
        name: "Shared sandbox",
        config: {
          template_id: "base",
          api_key: "e2b_secret_key",
        },
      },
    });

    expect(createResponse.statusCode).toBe(200);
    expect(createResponse.json()).toEqual(expect.objectContaining({
      backend: "e2b",
      name: "Shared sandbox",
      config: {
        template_id: "base",
      },
      hasStoredSecrets: true,
      secretKeys: ["api_key"],
    }));

    const [stored] = (rowsByTable.get(environmentConfigs) ?? []) as Array<Record<string, unknown>>;
    expect(stored).toBeTruthy();
    expect(stored.config).toEqual({ template_id: "base" });
    expect(stored.encryptedSecrets).toEqual(expect.any(String));
    expect(String(stored.encryptedSecrets)).not.toContain("e2b_secret_key");

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/admin/environments",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toEqual([
      expect.objectContaining({
        config: { template_id: "base" },
        hasStoredSecrets: true,
        secretKeys: ["api_key"],
      }),
    ]);
  });

  it("preserves stored environment secrets across public config updates and merges them back for runtime tests", async () => {
    const encryptionKey = "2".repeat(64);
    const { EnvironmentSecretsService } = await import("../services/environment-secrets.js");
    const secrets = new EnvironmentSecretsService(createConfig({ ENCRYPTION_KEY: encryptionKey }));
    const rowsByTable = new Map<object, unknown[]>([
      [
        environmentConfigs,
        [
          {
            id: "env-e2b-secure",
            tenantId: "acme",
            backend: "e2b",
            name: "Secure E2B",
            config: { template_id: "base" },
            encryptedSecrets: secrets.encryptSecrets({ api_key: "e2b_preserved_key" }),
            capabilities: [],
            isDefault: false,
          },
        ],
      ],
    ]);

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const app = createAdminApp();
    registerAdminRoutes(
      app,
      createConfig({ ENCRYPTION_KEY: encryptionKey }),
      {} as any,
      {} as any,
      createRouteDb(rowsByTable),
    );

    const updateResponse = await app.inject({
      method: "PUT",
      url: "/api/admin/environments/env-e2b-secure",
      payload: {
        config: {
          template_id: "hardened",
        },
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toEqual(expect.objectContaining({
      config: { template_id: "hardened" },
      hasStoredSecrets: true,
      secretKeys: ["api_key"],
    }));

    const testResponse = await app.inject({
      method: "POST",
      url: "/api/admin/environments/env-e2b-secure/test",
    });

    expect(testResponse.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith("https://api.e2b.dev/sandboxes", {
      method: "GET",
      headers: { "X-API-Key": "e2b_preserved_key" },
    });
    vi.unstubAllGlobals();
  });
});
