import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import {
  createRuntimeProfileInput,
  getRuntimeCatalog,
} from "./runtime-profile-service.js";

describe("createRuntimeProfileInput", () => {
  it("normalizes the example codex runtime profile input", () => {
    const input = createRuntimeProfileInput({
      tenantId: " acme ",
      profileKey: " default ",
      content: {
        model: "gpt-5-codex",
        skillBundles: [" using-superpowers "],
      },
    });

    expect(input.profileKey).toBe("default");
    expect(input.tenantId).toBe("acme");
    expect(input.content.runtimeFamily).toBe("codex");
    expect(input.content.skillBundles).toEqual(["using-superpowers"]);
    expect(input.content.pluginBundles).toEqual([]);
    expect(input.isDefault).toBe(false);
    expect(input.isActive).toBe(true);
  });
});

describe("getRuntimeCatalog", () => {
  it("discovers runtime bundles from the configured codex home", () => {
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

    expect(
      getRuntimeCatalog({ CODEX_HOME_TEMPLATE: codexHome } as any),
    ).toEqual({
      runtimeFamily: "codex",
      skills: [{ slug: "using-superpowers", name: "using-superpowers" }],
      plugins: [{ slug: "github", name: "github" }],
    });
  });
});
