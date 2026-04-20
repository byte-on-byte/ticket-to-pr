import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import fastify from "fastify";
import { describe, expect, it } from "vitest";

import { registerAdminRoutes } from "./routes.js";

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
});
