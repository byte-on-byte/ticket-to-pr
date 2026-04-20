import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type { Config } from "../config.js";
import { tenantRuntimeProfiles } from "../db/schema.js";

export type RuntimeFamily = "codex";

export type RuntimeProfileContent = {
  runtimeFamily?: RuntimeFamily;
  model?: string;
  skillBundles?: string[];
  pluginBundles?: string[];
  observabilityPolicy?: Record<string, unknown>;
};

export type CreateRuntimeProfileArgs = {
  tenantId: string;
  profileKey: string;
  description?: string | null;
  isDefault?: boolean;
  content: RuntimeProfileContent;
};

export type RuntimeCatalogEntry = {
  slug: string;
  name: string;
};

export function createRuntimeProfileInput(args: CreateRuntimeProfileArgs) {
  return {
    tenantId: args.tenantId.trim(),
    profileKey: args.profileKey.trim(),
    description: args.description ?? null,
    isDefault: args.isDefault ?? false,
    isActive: true,
    content: normalizeRuntimeProfileContent(args.content),
  };
}

export async function listProfiles(
  db: NodePgDatabase<any>,
  tenantId: string,
) {
  const rows = await db
    .select()
    .from(tenantRuntimeProfiles)
    .where(
      and(
        eq(tenantRuntimeProfiles.tenantId, tenantId),
        eq(tenantRuntimeProfiles.isActive, true),
      ),
    )
    .orderBy(asc(tenantRuntimeProfiles.profileKey));

  return rows.map((row) => ({
    ...row,
    content: normalizeRuntimeProfileContent(
      row.content as RuntimeProfileContent,
    ),
  }));
}

export function listAvailableSkills(
  config: Pick<Config, "CODEX_HOME_TEMPLATE">,
): RuntimeCatalogEntry[] {
  const codexHome = resolveCodexHome(config.CODEX_HOME_TEMPLATE);
  return discoverSkillBundles(codexHome);
}

export function listAvailablePlugins(
  config: Pick<Config, "CODEX_HOME_TEMPLATE">,
): RuntimeCatalogEntry[] {
  const codexHome = resolveCodexHome(config.CODEX_HOME_TEMPLATE);
  return discoverPluginBundles(codexHome);
}

export function getRuntimeCatalog(
  config: Pick<Config, "CODEX_HOME_TEMPLATE">,
) {
  return {
    runtimeFamily: "codex" as const,
    skills: listAvailableSkills(config),
    plugins: listAvailablePlugins(config),
  };
}

function normalizeRuntimeProfileContent(
  content: RuntimeProfileContent,
): RuntimeProfileContent & { runtimeFamily: RuntimeFamily } {
  return {
    ...content,
    runtimeFamily: inferRuntimeFamily(content),
    skillBundles: normalizeBundleList(content.skillBundles),
    pluginBundles: normalizeBundleList(content.pluginBundles),
  };
}

function inferRuntimeFamily(content: RuntimeProfileContent): RuntimeFamily {
  if (content.runtimeFamily) {
    return content.runtimeFamily;
  }

  if (content.model?.startsWith("gpt-5-codex")) {
    return "codex";
  }

  return "codex";
}

function normalizeBundleList(values?: string[]): string[] {
  if (!values) {
    return [];
  }

  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function resolveCodexHome(codexHomeTemplate: string): string | null {
  const template = codexHomeTemplate.trim();
  if (!template) {
    return null;
  }

  return resolve(template);
}

function discoverSkillBundles(codexHome: string | null): RuntimeCatalogEntry[] {
  return discoverBundles(codexHome, "skills", isValidSkillBundle);
}

function discoverPluginBundles(codexHome: string | null): RuntimeCatalogEntry[] {
  return discoverBundles(codexHome, "plugins", isValidPluginBundle);
}

function discoverBundles(
  codexHome: string | null,
  childDir: string,
  isValidBundle: (bundlePath: string) => boolean,
): RuntimeCatalogEntry[] {
  if (!codexHome) {
    return [];
  }

  const root = resolve(codexHome, childDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return [];
  }

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => isValidBundle(resolve(root, entry.name)))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => ({
      slug: entry.name,
      name: entry.name,
    }));
}

function isValidSkillBundle(bundlePath: string): boolean {
  const skillFile = resolve(bundlePath, "SKILL.md");
  if (!existsSync(skillFile)) {
    return false;
  }

  const content = readFileSync(skillFile, "utf8");
  return content.includes("name:") && content.includes("description:");
}

function isValidPluginBundle(bundlePath: string): boolean {
  for (const markerName of ["plugin.json", "package.json"]) {
    const markerFile = resolve(bundlePath, markerName);
    if (!existsSync(markerFile)) {
      continue;
    }

    try {
      const payload = JSON.parse(readFileSync(markerFile, "utf8")) as {
        name?: string;
      };
      if (payload.name) {
        return true;
      }
    } catch {
      continue;
    }
  }

  return false;
}
