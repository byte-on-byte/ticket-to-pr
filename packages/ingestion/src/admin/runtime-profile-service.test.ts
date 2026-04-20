import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import {
  createRuntimeProfileInput,
  getRuntimeCatalog,
  listAvailablePlugins,
  listAvailableSkills,
} from "./runtime-profile-service.js";

describe("createRuntimeProfileInput", () => {
  it("normalizes the example codex runtime profile input", () => {
    const input = createRuntimeProfileInput({
      tenantId: " acme ",
      profileKey: " default ",
      content: {
        model: "gpt-5-codex",
        skillBundles: [" using-superpowers ", "using-superpowers"],
        pluginBundles: [" github ", "github"],
      },
    });

    expect(input.profileKey).toBe("default");
    expect(input.tenantId).toBe("acme");
    expect(input.content.runtimeFamily).toBe("codex");
    expect(input.content.skillBundles).toEqual(["using-superpowers"]);
    expect(input.content.pluginBundles).toEqual(["github"]);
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
        pluginBundles: ["github", " github "],
      },
    });

    expect(input.description).toBe("");
    expect(input.isDefault).toBe(true);
    expect(input.content).toEqual({
      runtimeFamily: "codex",
      model: "gpt-5-codex",
      skillBundles: ["using-superpowers"],
      pluginBundles: ["github"],
      mcpServers: [],
    });
  });
});

describe("runtime catalog discovery", () => {
  it("discovers runtime bundles from the configured codex home", () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
    const skillDir = join(codexHome, "skills", "using-superpowers");
    const invalidSkillDir = join(codexHome, "skills", "notes");
    const pluginDir = join(codexHome, "plugins", "github");
    const malformedPluginDir = join(codexHome, "plugins", "broken-plugin");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(invalidSkillDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(malformedPluginDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );
    writeFileSync(join(pluginDir, "plugin.json"), '{"name":"github"}', "utf8");
    writeFileSync(join(malformedPluginDir, "plugin.json"), "{not-json", "utf8");

    expect(listAvailableSkills({ CODEX_HOME_TEMPLATE: codexHome } as any)).toEqual([
      { slug: "using-superpowers", name: "using-superpowers" },
    ]);
    expect(listAvailablePlugins({ CODEX_HOME_TEMPLATE: codexHome } as any)).toEqual([
      { slug: "github", name: "github" },
    ]);
    expect(getRuntimeCatalog({ CODEX_HOME_TEMPLATE: codexHome } as any)).toEqual({
      runtimeFamily: "codex",
      skills: [{ slug: "using-superpowers", name: "using-superpowers" }],
      plugins: [{ slug: "github", name: "github" }],
    });
  });
});
