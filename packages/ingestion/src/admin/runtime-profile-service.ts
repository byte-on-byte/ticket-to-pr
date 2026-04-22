import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { tenantRuntimeProfiles } from "../db/schema.js";
export type { RuntimeCatalogEntry } from "./runtime-catalog-types.js";
export {
  listAvailableSkills,
} from "./runtime-bundle-service.js";

export type RuntimeFamily = "codex";

export type RuntimeProfileContent = {
  runtimeFamily?: RuntimeFamily;
  model?: string;
  skillBundles?: string[];
  mcpServers?: string[];
  observabilityPolicy?: Record<string, unknown>;
};

export type CreateRuntimeProfileArgs = {
  tenantId: string;
  profileKey: string;
  description?: string | null;
  isDefault?: boolean;
  content: RuntimeProfileContent;
};

type RuntimeProfileRow = {
  id: string;
  tenantId: string;
  profileKey: string;
  description: string | null;
  isDefault: boolean;
  isActive: boolean;
  content: RuntimeProfileContent;
  createdAt?: Date;
  updatedAt?: Date;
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

  return rows.map((row) => normalizeRuntimeProfileRow(row as RuntimeProfileRow));
}

export async function createProfile(
  db: NodePgDatabase<any>,
  args: CreateRuntimeProfileArgs,
) {
  const input = createRuntimeProfileInput(args);
  const [inserted] = await db
    .insert(tenantRuntimeProfiles)
    .values(input)
    .returning();

  return normalizeRuntimeProfileRow(inserted as RuntimeProfileRow);
}

export async function updateProfile(
  db: NodePgDatabase<any>,
  args: {
    id: string;
    tenantId: string;
    description?: string | null;
    isDefault?: boolean;
    content?: RuntimeProfileContent;
  },
) {
  const [existing] = await db
    .select()
    .from(tenantRuntimeProfiles)
    .where(
      and(
        eq(tenantRuntimeProfiles.id, args.id),
        eq(tenantRuntimeProfiles.tenantId, args.tenantId),
      ),
    )
    .limit(1);

  if (!existing) {
    return null;
  }

  const current = normalizeRuntimeProfileRow(existing as RuntimeProfileRow);
  const nextContent = normalizeRuntimeProfileContent({
    ...current.content,
    ...args.content,
  });

  const [updated] = await db
    .update(tenantRuntimeProfiles)
    .set({
      description: args.description ?? current.description,
      isDefault: args.isDefault ?? current.isDefault,
      content: nextContent,
      updatedAt: new Date(),
    })
    .where(eq(tenantRuntimeProfiles.id, args.id))
    .returning();

  return normalizeRuntimeProfileRow(updated as RuntimeProfileRow);
}

function normalizeRuntimeProfileContent(
  content: RuntimeProfileContent,
): RuntimeProfileContent & { runtimeFamily: RuntimeFamily } {
  return {
    ...content,
    runtimeFamily: inferRuntimeFamily(content),
    skillBundles: normalizeBundleList(content.skillBundles),
    mcpServers: normalizeBundleList(content.mcpServers),
  };
}

function normalizeRuntimeProfileRow(row: RuntimeProfileRow) {
  return {
    ...row,
    content: normalizeRuntimeProfileContent(row.content as RuntimeProfileContent),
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
