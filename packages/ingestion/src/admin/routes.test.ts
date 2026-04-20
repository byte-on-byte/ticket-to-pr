import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentRuns,
  agentSessions,
  tenantRuntimeProfiles,
  tickets,
  workflowArtifacts,
  workflowEvents,
} from "../db/schema.js";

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
                limit: async () => [],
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

function isSqlParam(value: unknown): value is { value: unknown } {
  return !!value && typeof value === "object" && "value" in (value as Record<string, unknown>);
}

function extractFilters(condition: unknown): Array<{ key: string; value: unknown }> {
  if (!isQueryChunk(condition)) {
    return [];
  }

  const filters: Array<{ key: string; value: unknown }> = [];
  for (let index = 0; index < condition.queryChunks.length; index += 1) {
    const chunk = condition.queryChunks[index];
    filters.push(...extractFilters(chunk));

    const maybeColumn = condition.queryChunks[index];
    const maybeOperator = condition.queryChunks[index + 1];
    const maybeParam = condition.queryChunks[index + 2];
    if (isColumnRef(maybeColumn) && isSqlEqualsChunk(maybeOperator) && isSqlParam(maybeParam)) {
      filters.push({
        key: toRowKey(maybeColumn.name),
        value: maybeParam.value,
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

  return rows.filter((row) => filters.every((filter) => row[filter.key] === filter.value));
}

function createRouteDb(rowsByTable = new Map<object, unknown[]>()) {
  return {
    select(_selection?: unknown) {
      return {
        from(table?: object) {
          return {
            where(condition?: unknown) {
              const filtered = applyCondition(
                [...(rowsByTable.get(table ?? {}) ?? [])] as Array<Record<string, unknown>>,
                condition,
              );
              return {
                limit: async (count = filtered.length) => filtered.slice(0, count),
                orderBy: async () => filtered,
              };
            },
            limit: async (count = (rowsByTable.get(table ?? {}) ?? []).length) =>
              (rowsByTable.get(table ?? {}) ?? []).slice(0, count),
            orderBy: async () => [...(rowsByTable.get(table ?? {}) ?? [])],
          };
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
              return {
                returning: async () => {
                  const rows = [...(rowsByTable.get(table ?? {}) ?? [])] as Array<Record<string, unknown>>;
                  const filtered = applyCondition(rows, condition);
                  if (filtered.length === 0) {
                    return [];
                  }

                  const updatedRows = rows.map((row) => (
                    filtered.includes(row)
                      ? { ...row, ...values }
                      : row
                  ));
                  rowsByTable.set(table ?? {}, updatedRows);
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

beforeEach(() => {
  redisFactoryState.queue.length = 0;
});

describe("registerAdminRoutes runtime endpoints", () => {
  it("publishes explicit feature flags for the admin UI", async () => {
    const app = fastify();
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
    expect(response.json()).toEqual({
      serviceBaseUrl: "http://localhost:3000",
      featureFlags: {
        phase1RuntimeV2: true,
        codexOnlyOnboardingV1: true,
      },
    });
  });

  it("serves runtime catalog from the configured codex home template", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
    const skillDir = join(codexHome, "skills", "using-superpowers");
    const invalidSkillDir = join(codexHome, "skills", "notes");
    const pluginDir = join(codexHome, "plugins", "github");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(invalidSkillDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );
    writeFileSync(join(pluginDir, "plugin.json"), '{"name":"github"}', "utf8");

    const app = fastify();
    registerAdminRoutes(
      app,
      createConfig({ CODEX_HOME_TEMPLATE: codexHome }),
      {} as any,
      {} as any,
      createStubDb(),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/admin/runtime/catalog",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      runtimeFamily: "codex",
      skills: [{ slug: "using-superpowers", name: "using-superpowers" }],
      plugins: [{ slug: "github", name: "github" }],
    });
  });

  it("serves normalized runtime profiles for the requested tenant", async () => {
    const app = fastify();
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
          pluginBundles: [],
          mcpServers: [],
        },
      }),
    ]);
  });

  it("creates and updates runtime profiles for the tenant", async () => {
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
    const app = fastify();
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
          pluginBundles: [],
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
          pluginBundles: ["github"],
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
          pluginBundles: ["github"],
          mcpServers: [],
        },
      }),
    );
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
    const app = fastify();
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
            id: "tenant-a-default",
            tenantId: "tenant-a",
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
    const app = fastify();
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
        tenantId: "tenant-a",
        isDefault: true,
        content: { model: "gpt-5-codex" },
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Runtime profile not found" });
    expect(rowsByTable.get(tenantRuntimeProfiles)).toEqual([
      expect.objectContaining({ id: "tenant-a-default", tenantId: "tenant-a", isDefault: true }),
      expect.objectContaining({ id: "tenant-b-profile", tenantId: "tenant-b", isDefault: true }),
    ]);
  });

  it("includes projected durable run detail on the job detail endpoint", async () => {
    const app = fastify();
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
        runProjections: {
          "run-1": {
            timeline: [
              { id: 1, label: "thread.started", payload: {} },
              { id: 2, label: "turn.started", payload: { turn_id: "t1" } },
            ],
            artifacts: [
              {
                key: "codex-output",
                kind: "transcript",
                path: "/tmp/codex-output.jsonl",
              },
            ],
          },
        },
      }),
    );
  });

  it("buffers ticket SSE messages that arrive during history replay and flushes them once", async () => {
    const app = fastify();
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
    const app = fastify();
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
});
