import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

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

const AVAILABLE_SKILL_BUNDLES: RuntimeCatalogEntry[] = [
  { slug: "using-superpowers", name: "Using Superpowers" },
  { slug: "karpathy-guidelines", name: "Karpathy Guidelines" },
];

const AVAILABLE_PLUGIN_BUNDLES: RuntimeCatalogEntry[] = [
  { slug: "github", name: "GitHub" },
  { slug: "playwright", name: "Playwright" },
];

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

export function listAvailableSkills(): RuntimeCatalogEntry[] {
  return [...AVAILABLE_SKILL_BUNDLES];
}

export function listAvailablePlugins(): RuntimeCatalogEntry[] {
  return [...AVAILABLE_PLUGIN_BUNDLES];
}

export function getRuntimeCatalog() {
  return {
    runtimeFamily: "codex" as const,
    skills: listAvailableSkills(),
    plugins: listAvailablePlugins(),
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

  return values.map((value) => value.trim()).filter(Boolean);
}
