import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentRuns,
  agentSessions,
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

function createRouteDb(rowsByTable = new Map<object, unknown[]>()) {
  return {
    select(_selection?: unknown) {
      return {
        from(table?: object) {
          const rows = rowsByTable.get(table ?? {}) ?? [];
          return {
            where(_condition?: unknown) {
              return {
                limit: async (count = rows.length) => rows.slice(0, count),
                orderBy: async () => rows,
              };
            },
            limit: async (count = rows.length) => rows.slice(0, count),
            orderBy: async () => rows,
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
        },
      }),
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
