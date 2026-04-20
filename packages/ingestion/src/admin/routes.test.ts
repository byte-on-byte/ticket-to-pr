import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import fastify from "fastify";
import { describe, expect, it } from "vitest";

import { registerAdminRoutes } from "./routes.js";
import {
  agentRuns,
  agentSessions,
  tickets,
  workflowArtifacts,
  workflowEvents,
} from "../db/schema.js";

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
});
