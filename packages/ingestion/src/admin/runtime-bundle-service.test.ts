import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRuntimeSkill,
  ensureManagedRuntimeBundlesInstalled,
  getRuntimeCatalog,
  installRuntimeBundle,
} from "./runtime-bundle-service.js";

function createConfig(overrides: Record<string, unknown> = {}) {
  return {
    CODEX_HOME_TEMPLATE: "",
    CODEX_BUNDLE_HOME: "",
    ...overrides,
  } as any;
}

describe("runtime bundle catalog", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("merges installed bundles with official OpenAI curated skills", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-bundles-"));
    const isolatedCodexHome = mkdtempSync(join(tmpdir(), "codex-home-empty-"));
    const installedSkillDir = join(managedHome, "skills", "using-superpowers");
    mkdirSync(installedSkillDir, { recursive: true });
    writeFileSync(
      join(installedSkillDir, "SKILL.md"),
      "---\nname: using-superpowers\ndescription: Required skill\n---\n",
      "utf8",
    );

    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify([
      {
        type: "dir",
        name: "using-superpowers",
        path: "skills/.curated/using-superpowers",
        html_url: "https://github.com/openai/skills/tree/main/skills/.curated/using-superpowers",
      },
      {
        type: "dir",
        name: "karpathy-guidelines",
        path: "skills/.curated/karpathy-guidelines",
        html_url: "https://github.com/openai/skills/tree/main/skills/.curated/karpathy-guidelines",
      },
    ]), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    const catalog = await getRuntimeCatalog(null, createConfig({
      CODEX_HOME_TEMPLATE: isolatedCodexHome,
      CODEX_BUNDLE_HOME: managedHome,
    }), "tenant-acme");

    expect(catalog.runtimeFamily).toBe("codex");
    expect(catalog.skills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        slug: "using-superpowers",
        installState: "installed",
      }),
      expect.objectContaining({
        slug: "karpathy-guidelines",
        source: "openai_curated",
        installState: "available",
      }),
    ]));
  });

  it("installs a custom local-path bundle into the managed Codex bundle home", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-bundles-managed-"));
    const customRoot = mkdtempSync(join(tmpdir(), "custom-bundle-"));
    const skillSourceDir = join(customRoot, "incident-triage");
    mkdirSync(skillSourceDir, { recursive: true });
    writeFileSync(
      join(skillSourceDir, "SKILL.md"),
      "---\nname: incident-triage\ndescription: Custom incident triage skill\n---\n",
      "utf8",
    );

    const installed = await installRuntimeBundle(null, createConfig({
      CODEX_BUNDLE_HOME: managedHome,
    }), {
      tenantId: "tenant-acme",
      kind: "skill",
      sourceRef: skillSourceDir,
    });

    expect(installed).toEqual(expect.objectContaining({
      slug: "incident-triage",
      source: "custom",
      installState: "installed",
    }));
    expect(existsSync(join(managedHome, "skills", "incident-triage", "SKILL.md"))).toBe(true);
    expect(
      readFileSync(join(managedHome, "skills", "incident-triage", "SKILL.md"), "utf8"),
    ).toContain("Custom incident triage skill");
  });

  it("installs an OpenAI curated skill through the GitHub contents API", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-bundles-openai-"));

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          type: "file",
          name: "SKILL.md",
          path: "skills/.curated/using-superpowers/SKILL.md",
          download_url: "https://raw.githubusercontent.com/openai/skills/main/skills/.curated/using-superpowers/SKILL.md",
        },
      ]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(
        "---\nname: using-superpowers\ndescription: Official skill\n---\n",
        {
          status: 200,
          headers: { "content-type": "text/plain" },
        },
      ));

    const installed = await installRuntimeBundle(null, createConfig({
      CODEX_BUNDLE_HOME: managedHome,
    }), {
      tenantId: "tenant-acme",
      kind: "skill",
      sourceType: "openai_curated",
      sourceRef: "using-superpowers",
    });

    expect(installed).toEqual(expect.objectContaining({
      slug: "using-superpowers",
      source: "openai_curated",
      installState: "installed",
    }));
    expect(existsSync(join(managedHome, "skills", "using-superpowers", "SKILL.md"))).toBe(true);
  });

  it("creates a custom skill bundle from inline instructions", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-bundles-inline-skill-"));
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-inline-skill-"));

    const created = await createRuntimeSkill(null, createConfig({
      CODEX_HOME_TEMPLATE: codexHome,
      CODEX_BUNDLE_HOME: managedHome,
    }), {
      tenantId: "tenant-acme",
      slug: "incident-triage",
      displayName: "Incident Triage",
      description: "Guide Codex through investigating incidents",
      instructions: "Check recent changes, reproduce the issue, and summarize probable root causes.",
    });

    expect(created).toEqual(expect.objectContaining({
      slug: "incident-triage",
      name: "Incident Triage",
      source: "custom",
      installState: "installed",
    }));
    expect(
      readFileSync(join(managedHome, "skills", "incident-triage", "SKILL.md"), "utf8"),
    ).toContain("Guide Codex through investigating incidents");
    expect(
      readFileSync(join(managedHome, "skills", "incident-triage", "SKILL.md"), "utf8"),
    ).toContain("Check recent changes, reproduce the issue");
    expect(existsSync(join(codexHome, "skills", "incident-triage", "SKILL.md"))).toBe(false);
  });

  it("promotes selected local bundles into the managed Codex bundle home", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-bundles-promote-managed-"));
    const codexHome = mkdtempSync(join(tmpdir(), "codex-bundles-promote-source-"));
    const skillDir = join(codexHome, "skills", "karpathy-guidelines");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: karpathy-guidelines\ndescription: Behavioral guardrails\n---\n",
      "utf8",
    );

    await ensureManagedRuntimeBundlesInstalled(null, createConfig({
      CODEX_HOME_TEMPLATE: codexHome,
      CODEX_BUNDLE_HOME: managedHome,
    }), {
      tenantId: "tenant-acme",
      skillBundles: ["karpathy-guidelines"],
    });

    expect(existsSync(join(managedHome, "skills", "karpathy-guidelines", "SKILL.md"))).toBe(true);
  });
});
