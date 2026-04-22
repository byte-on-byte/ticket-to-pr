import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import {
  createRuntimeProfileInput,
  listAvailableSkills,
} from "./runtime-profile-service.js";
import { getRuntimeCatalog } from "./runtime-bundle-service.js";

describe("createRuntimeProfileInput", () => {
  it("normalizes the example codex runtime profile input", () => {
    const input = createRuntimeProfileInput({
      tenantId: " acme ",
      profileKey: " default ",
      content: {
        model: "gpt-5-codex",
        skillBundles: [" using-superpowers ", "using-superpowers"],
      },
    });

    expect(input.profileKey).toBe("default");
    expect(input.tenantId).toBe("acme");
    expect(input.content.runtimeFamily).toBe("codex");
    expect(input.content.skillBundles).toEqual(["using-superpowers"]);
    expect(input.content.mcpServers).toEqual([]);
    expect(input.isDefault).toBe(false);
    expect(input.isActive).toBe(true);
  });
});

describe("runtime profile normalization", () => {
  it("keeps runtime profile content stable for the admin form", () => {
    const input = createRuntimeProfileInput({
      tenantId: "acme",
      profileKey: " default ",
      description: "",
      isDefault: true,
      content: {
        runtimeFamily: "codex",
        model: "gpt-5-codex",
        skillBundles: ["using-superpowers", " using-superpowers ", ""],
      },
    });

    expect(input.description).toBe("");
    expect(input.isDefault).toBe(true);
    expect(input.content).toEqual({
      runtimeFamily: "codex",
      model: "gpt-5-codex",
      skillBundles: ["using-superpowers"],
      mcpServers: [],
    });
  });
});

describe("runtime catalog discovery", () => {
  it("discovers runtime bundles from the configured codex home", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
    const skillDir = join(codexHome, "skills", "using-superpowers");
    const invalidSkillDir = join(codexHome, "skills", "notes");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(invalidSkillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );

    expect(listAvailableSkills({ CODEX_HOME_TEMPLATE: codexHome, CODEX_BUNDLE_HOME: "" } as any)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: "using-superpowers", name: "using-superpowers" }),
      ]),
    );
    await expect(
      getRuntimeCatalog(null, { CODEX_HOME_TEMPLATE: codexHome, CODEX_BUNDLE_HOME: "" } as any),
    ).resolves.toEqual(expect.objectContaining({
      runtimeFamily: "codex",
      skills: expect.arrayContaining([
        expect.objectContaining({ slug: "using-superpowers", name: "using-superpowers" }),
      ]),
      mcpServers: expect.arrayContaining([
        expect.objectContaining({ slug: "openaiDeveloperDocs", kind: "mcp_server" }),
      ]),
    }));
  });

  it("uses the managed bundle home when CODEX_HOME_TEMPLATE is unset", () => {
    const homeRoot = mkdtempSync(join(tmpdir(), "codex-home-fallback-"));
    const codexHome = join(homeRoot, ".codex");
    const skillDir = join(codexHome, "skills", "using-superpowers");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );

    const previousHome = process.env.HOME;
    process.env.HOME = homeRoot;
    try {
      expect(listAvailableSkills({ CODEX_HOME_TEMPLATE: "", CODEX_BUNDLE_HOME: codexHome } as any)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ slug: "using-superpowers", name: "using-superpowers" }),
        ]),
      );
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });
});
