import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type { Config } from "../config.js";
import { tenantRuntimeBundles } from "../db/schema.js";
import { getRuntimeMcpCatalog } from "./runtime-mcp-service.js";
import type { RuntimeCatalogEntry } from "./runtime-catalog-types.js";
import { resolveCodexCatalogRoots, resolveManagedCodexBundleHome } from "./runtime-paths.js";

export type RuntimeBundleKind = "skill";
export type RuntimeBundleSource = "managed" | "configured_home" | "openai_curated" | "custom";
export type RuntimeBundleInstallState = "installed" | "available";
export type RuntimeBundleSourceType = "openai_curated" | "local_path" | "github_url" | "inline";

export type RuntimeCatalogResponse = {
  runtimeFamily: "codex";
  skills: RuntimeCatalogEntry[];
  mcpServers: RuntimeCatalogEntry[];
};

type InstalledBundleRecord = RuntimeCatalogEntry & {
  installPath: string;
};

type RegisteredBundleRow = {
  id: string;
  tenantId: string | null;
  runtimeFamily: string;
  bundleKind: string;
  slug: string;
  displayName: string;
  description: string | null;
  sourceType: string;
  sourceRef: string | null;
  installPath: string;
  homepageUrl: string | null;
  metadata: Record<string, unknown>;
  isShared: boolean;
  isActive: boolean;
};

type GithubPathRef = {
  owner: string;
  repo: string;
  ref: string;
  path: string;
};

const OPENAI_SKILLS_REPO = "https://github.com/openai/skills";
const OPENAI_CURATED_SKILLS_API =
  "https://api.github.com/repos/openai/skills/contents/skills/.curated";
const OFFICIAL_SKILL_CACHE_TTL_MS = 5 * 60 * 1000;

let officialSkillCache:
  | { expiresAt: number; entries: RuntimeCatalogEntry[] }
  | null = null;

export function listAvailableSkills(
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
): RuntimeCatalogEntry[] {
  return listInstalledBundles(config, "skill");
}

export async function getRuntimeCatalog(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  tenantId?: string,
): Promise<RuntimeCatalogResponse> {
  const [registeredBundles, officialSkills, mcpServers] = await Promise.all([
    listRegisteredBundles(db, tenantId),
    listOfficialOpenAiSkills(),
    getRuntimeMcpCatalog(db, config, tenantId),
  ]);
  const installedSkills = applyBundleRegistry(
    listInstalledBundles(config, "skill"),
    registeredBundles,
  );
  const installedSkillSlugs = new Set(installedSkills.map((entry) => entry.slug));
  const availableOfficialSkills = officialSkills
    .filter((entry) => !installedSkillSlugs.has(entry.slug))
    .map((entry) => {
      const registered = registeredBundles.get(bundleRegistryKey("skill", entry.slug));
      return registered ? withRegistryMetadata(entry, registered) : entry;
    });

  return {
    runtimeFamily: "codex",
    skills: sortCatalogEntries([...installedSkills, ...availableOfficialSkills]),
    mcpServers,
  };
}

export async function assertRuntimeBundlesExist(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  tenantId: string,
  content: {
    skillBundles?: string[];
    mcpServers?: string[];
  },
): Promise<void> {
  const installedCatalog = await getInstalledRuntimeCatalog(db, config, tenantId);
  const installedSkillSlugs = new Set(installedCatalog.skills.map((entry) => entry.slug));
  const installedMcpSlugs = new Set(installedCatalog.mcpServers.map((entry) => entry.slug));

  for (const slug of content.skillBundles || []) {
    if (!installedSkillSlugs.has(slug)) {
      throw new Error(`Unknown skill bundle: ${slug}`);
    }
  }

  for (const slug of content.mcpServers || []) {
    if (!installedMcpSlugs.has(slug)) {
      throw new Error(`Unknown MCP server: ${slug}`);
    }
  }
}

export async function ensureManagedRuntimeBundlesInstalled(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  args: {
    tenantId: string;
    skillBundles?: string[];
    mcpServers?: string[];
  },
): Promise<void> {
  const managedHome = resolveManagedCodexBundleHome(config);
  const installedSkills = listInstalledBundleRecords(config, "skill");

  for (const slug of args.skillBundles || []) {
    await ensureManagedBundleInstalled(db, args.tenantId, managedHome, installedSkills, "skill", slug);
  }

  const { ensureManagedRuntimeMcpServersInstalled } = await import("./runtime-mcp-service.js");
  await ensureManagedRuntimeMcpServersInstalled(db, config, {
    tenantId: args.tenantId,
    mcpServers: args.mcpServers,
  });
}

export async function installRuntimeBundle(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  args: {
    tenantId: string;
    kind: RuntimeBundleKind;
    sourceType?: RuntimeBundleSourceType;
    sourceRef: string;
  },
): Promise<RuntimeCatalogEntry> {
  const managedHome = resolveManagedCodexBundleHome(config);
  const stagingRoot = mkdtempSync(join(tmpdir(), "runtime-bundle-"));
  const stagingDir = join(stagingRoot, "bundle");
  mkdirSync(stagingDir, { recursive: true });

  let sourceType = args.sourceType ?? inferRuntimeBundleSourceType(args.sourceRef);
  let homepageUrl: string | null = null;

  try {
    if (sourceType === "openai_curated") {
      const slug = args.sourceRef.trim();
      homepageUrl = `${OPENAI_SKILLS_REPO}/tree/main/skills/.curated/${slug}`;
      await downloadGithubDirectory(
        {
          owner: "openai",
          repo: "skills",
          ref: "main",
          path: `skills/.curated/${slug}`,
        },
        stagingDir,
      );
    } else if (sourceType === "github_url") {
      const parsed = parseGithubTreeUrl(args.sourceRef);
      homepageUrl = args.sourceRef.trim();
      await downloadGithubDirectory(parsed, stagingDir);
    } else {
      copyBundleFromLocalPath(args.sourceRef, stagingDir);
      sourceType = "local_path";
    }

    const entry = loadCatalogEntry(stagingDir, args.kind, {
      installState: "installed",
      source: sourceType === "openai_curated" ? "openai_curated" : "custom",
      sourceRef: args.sourceRef.trim(),
      homepageUrl,
    });
    if (!entry) {
      throw new Error(`Imported ${args.kind} bundle is invalid`);
    }

    await verifyBundleOwnership(db, args.tenantId, entry, sourceType);

    const targetDir = join(
      managedHome,
      bundleChildDir(args.kind),
      entry.slug,
    );
    mkdirSync(join(managedHome, bundleChildDir(args.kind)), { recursive: true });
    rmSync(targetDir, { recursive: true, force: true });
    cpSync(stagingDir, targetDir, { recursive: true });

    await upsertRegisteredBundle(db, {
      tenantId: sourceType === "openai_curated" ? null : args.tenantId,
      runtimeFamily: "codex",
      bundleKind: args.kind,
      slug: entry.slug,
      displayName: entry.name,
      description: entry.description ?? null,
      sourceType,
      sourceRef: args.sourceRef.trim(),
      installPath: targetDir,
      homepageUrl,
      metadata: {},
      isShared: sourceType === "openai_curated",
      isActive: true,
    });

    return entry;
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export async function createRuntimeSkill(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  args: {
    tenantId: string;
    slug: string;
    displayName?: string;
    description: string;
    instructions: string;
  },
): Promise<RuntimeCatalogEntry> {
  const slug = normalizeRuntimeBundleSlug(args.slug);
  const description = args.description.trim();
  const instructions = args.instructions.trim();
  if (!description) {
    throw new Error("Skill description is required");
  }
  if (!instructions) {
    throw new Error("Skill instructions are required");
  }

  const entry: RuntimeCatalogEntry = {
    slug,
    name: args.displayName?.trim() || slug,
    description,
    kind: "skill",
    source: "custom",
    installState: "installed",
    sourceRef: `inline:${slug}`,
    homepageUrl: null,
  };
  await verifyBundleOwnership(db, args.tenantId, entry, "inline");

  const managedHome = resolveManagedCodexBundleHome(config);
  const targetDir = join(managedHome, "skills", slug);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(
    join(targetDir, "SKILL.md"),
    buildInlineSkillMarkdown({
      slug,
      description,
      instructions,
      displayName: args.displayName?.trim() || slug,
    }),
    "utf8",
  );

  await upsertRegisteredBundle(db, {
    tenantId: args.tenantId,
    runtimeFamily: "codex",
    bundleKind: "skill",
    slug,
    displayName: args.displayName?.trim() || slug,
    description,
    sourceType: "inline",
    sourceRef: `inline:${slug}`,
    installPath: targetDir,
    homepageUrl: null,
    metadata: { inline: true },
    isShared: false,
    isActive: true,
  });

  return entry;
}

function sortCatalogEntries(entries: RuntimeCatalogEntry[]): RuntimeCatalogEntry[] {
  return [...entries].sort((left, right) => {
    if (left.installState !== right.installState) {
      return left.installState === "installed" ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
}

async function getInstalledRuntimeCatalog(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  tenantId?: string,
): Promise<RuntimeCatalogResponse> {
  const [registeredBundles, mcpServers] = await Promise.all([
    listRegisteredBundles(db, tenantId),
    getRuntimeMcpCatalog(db, config, tenantId),
  ]);
  return {
    runtimeFamily: "codex",
    skills: sortCatalogEntries(
      applyBundleRegistry(listInstalledBundles(config, "skill"), registeredBundles),
    ),
    mcpServers: mcpServers.filter((entry) => entry.installState === "installed"),
  };
}

function listInstalledBundles(
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  kind: RuntimeBundleKind,
): RuntimeCatalogEntry[] {
  const bundles = new Map<string, InstalledBundleRecord>();
  const managedHome = resolveManagedCodexBundleHome(config);
  const roots = resolveCodexCatalogRoots(config);

  for (const root of roots) {
    const rootSource: RuntimeBundleSource = root === managedHome ? "managed" : "configured_home";
    for (const entry of listBundleRecords(root, kind, rootSource)) {
      if (!bundles.has(entry.slug)) {
        bundles.set(entry.slug, entry);
      }
    }
  }

  return [...bundles.values()]
    .map(({ installPath: _installPath, ...entry }) => entry)
    .sort((left, right) => left.name.localeCompare(right.name));
}

function listInstalledBundleRecords(
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  kind: RuntimeBundleKind,
): InstalledBundleRecord[] {
  const bundles = new Map<string, InstalledBundleRecord>();
  const managedHome = resolveManagedCodexBundleHome(config);
  const roots = resolveCodexCatalogRoots(config);

  for (const root of roots) {
    const rootSource: RuntimeBundleSource = root === managedHome ? "managed" : "configured_home";
    for (const entry of listBundleRecords(root, kind, rootSource)) {
      if (!bundles.has(entry.slug)) {
        bundles.set(entry.slug, entry);
      }
    }
  }

  return [...bundles.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function listBundleRecords(
  codexHome: string,
  kind: RuntimeBundleKind,
  rootSource: RuntimeBundleSource,
): InstalledBundleRecord[] {
  const bundleRoot = resolve(codexHome, bundleChildDir(kind));
  if (!existsSync(bundleRoot) || !statSync(bundleRoot).isDirectory()) {
    return [];
  }

  const entries: InstalledBundleRecord[] = [];
  for (const dirent of readdirSync(bundleRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) {
      continue;
    }
    const bundlePath = resolve(bundleRoot, dirent.name);
    const entry = loadCatalogEntry(bundlePath, kind, {
      installState: "installed",
      source: rootSource,
    });
    if (entry) {
      entries.push({ ...entry, installPath: bundlePath });
    }
  }
  return entries;
}

async function ensureManagedBundleInstalled(
  db: NodePgDatabase<any> | null | undefined,
  tenantId: string,
  managedHome: string,
  installedBundles: InstalledBundleRecord[],
  kind: RuntimeBundleKind,
  slug: string,
): Promise<void> {
  const existingManagedEntry = installedBundles.find(
    (entry) => entry.slug === slug && entry.source === "managed",
  );
  if (existingManagedEntry) {
    return;
  }

  const sourceEntry = installedBundles.find((entry) => entry.slug === slug);
  if (!sourceEntry) {
    throw new Error(`Unknown ${kind} bundle: ${slug}`);
  }

  const targetDir = join(managedHome, bundleChildDir(kind), sourceEntry.slug);
  mkdirSync(join(managedHome, bundleChildDir(kind)), { recursive: true });
  rmSync(targetDir, { recursive: true, force: true });
  cpSync(sourceEntry.installPath, targetDir, { recursive: true });

  await upsertRegisteredBundle(db, {
    tenantId,
    runtimeFamily: "codex",
    bundleKind: kind,
    slug: sourceEntry.slug,
    displayName: sourceEntry.name,
    description: sourceEntry.description ?? null,
    sourceType: "local_path",
    sourceRef: sourceEntry.installPath,
    installPath: targetDir,
    homepageUrl: sourceEntry.homepageUrl ?? null,
    metadata: {},
    isShared: false,
    isActive: true,
  });
}

function loadCatalogEntry(
  bundlePath: string,
  kind: RuntimeBundleKind,
  overrides: Partial<RuntimeCatalogEntry>,
): RuntimeCatalogEntry | null {
  const metadata = readSkillMetadata(bundlePath);
  if (!metadata) {
    return null;
  }
  return {
    slug: metadata.slug,
    name: metadata.name,
    description: metadata.description ?? null,
    kind,
    source: overrides.source ?? "managed",
    installState: overrides.installState ?? "installed",
    sourceRef: overrides.sourceRef ?? null,
    homepageUrl: overrides.homepageUrl ?? null,
  };
}

function readSkillMetadata(bundlePath: string): { slug: string; name: string; description?: string | null } | null {
  const skillFile = resolve(bundlePath, "SKILL.md");
  if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
    return null;
  }

  const content = readFileSync(skillFile, "utf8");
  const nameMatch = content.match(/^name:\s*(.+)$/m);
  const descriptionMatch = content.match(/^description:\s*(.+)$/m);
  if (!nameMatch || !descriptionMatch) {
    return null;
  }

  const slug = normalizeFrontmatterValue(nameMatch[1]);
  return {
    slug,
    name: slug,
    description: normalizeFrontmatterValue(descriptionMatch[1]),
  };
}

async function listOfficialOpenAiSkills(): Promise<RuntimeCatalogEntry[]> {
  if (process.env.NODE_ENV === "test" && !isMockedFetch(globalThis.fetch)) {
    return [];
  }

  const now = Date.now();
  if (officialSkillCache && officialSkillCache.expiresAt > now) {
    return officialSkillCache.entries;
  }

  try {
    const response = await fetch(OPENAI_CURATED_SKILLS_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "ticket-to-pr-admin",
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json();
    const entries = Array.isArray(payload)
      ? payload
        .filter((item) => item && item.type === "dir" && typeof item.name === "string")
        .map((item) => ({
          slug: item.name,
          name: item.name,
          description: "Official OpenAI skill",
          kind: "skill" as const,
          source: "openai_curated" as const,
          installState: "available" as const,
          sourceRef: item.name,
          homepageUrl: typeof item.html_url === "string" ? item.html_url : null,
        }))
      : [];
    officialSkillCache = {
      expiresAt: now + OFFICIAL_SKILL_CACHE_TTL_MS,
      entries,
    };
    return entries;
  } catch {
    return [];
  }
}

function isMockedFetch(fetchFn: typeof fetch | undefined): boolean {
  return !!fetchFn && typeof (fetchFn as { mock?: unknown }).mock === "object";
}

function applyBundleRegistry(
  entries: RuntimeCatalogEntry[],
  registry: Map<string, RegisteredBundleRow>,
): RuntimeCatalogEntry[] {
  return entries.map((entry) => {
    const registered = registry.get(bundleRegistryKey(entry.kind, entry.slug));
    return registered ? withRegistryMetadata(entry, registered) : entry;
  });
}

function withRegistryMetadata(
  entry: RuntimeCatalogEntry,
  row: RegisteredBundleRow,
): RuntimeCatalogEntry {
  return {
    ...entry,
    name: row.displayName || entry.name,
    description: row.description ?? entry.description ?? null,
    source:
      row.sourceType === "openai_curated"
        ? "openai_curated"
        : row.sourceType === "local_path" || row.sourceType === "github_url" || row.sourceType === "inline"
          ? "custom"
          : entry.source,
    sourceRef: row.sourceRef ?? entry.sourceRef ?? null,
    homepageUrl: row.homepageUrl ?? entry.homepageUrl ?? null,
  };
}

async function listRegisteredBundles(
  db: NodePgDatabase<any> | null | undefined,
  tenantId?: string,
): Promise<Map<string, RegisteredBundleRow>> {
  if (!db) {
    return new Map();
  }

  const visibilityClause = tenantId
    ? or(
      eq(tenantRuntimeBundles.isShared, true),
      eq(tenantRuntimeBundles.tenantId, tenantId),
      isNull(tenantRuntimeBundles.tenantId),
    )
    : or(eq(tenantRuntimeBundles.isShared, true), isNull(tenantRuntimeBundles.tenantId));
  const rows = await db
    .select()
    .from(tenantRuntimeBundles)
    .where(
      and(
        eq(tenantRuntimeBundles.runtimeFamily, "codex"),
        eq(tenantRuntimeBundles.isActive, true),
        visibilityClause,
      ),
    )
    .orderBy(
      asc(tenantRuntimeBundles.bundleKind),
      asc(tenantRuntimeBundles.slug),
    );

  return new Map(
    rows.map((row) => [
      bundleRegistryKey(row.bundleKind as RuntimeCatalogEntry["kind"], row.slug),
      row as RegisteredBundleRow,
    ]),
  );
}

async function verifyBundleOwnership(
  db: NodePgDatabase<any> | null | undefined,
  tenantId: string,
  entry: RuntimeCatalogEntry,
  sourceType: RuntimeBundleSourceType,
): Promise<void> {
  if (!db) {
    return;
  }

  const [existing] = await db
    .select()
    .from(tenantRuntimeBundles)
    .where(
      and(
        eq(tenantRuntimeBundles.runtimeFamily, "codex"),
        eq(tenantRuntimeBundles.bundleKind, entry.kind),
        eq(tenantRuntimeBundles.slug, entry.slug),
      ),
    )
    .limit(1);

  if (!existing) {
    return;
  }

  const existingRow = existing as RegisteredBundleRow;
  if (existingRow.isShared && existingRow.sourceType === sourceType) {
    return;
  }

  if (existingRow.tenantId && existingRow.tenantId !== tenantId) {
    throw new Error(
      `${entry.kind} bundle "${entry.slug}" is already registered to tenant ${existingRow.tenantId}`,
    );
  }
}

async function upsertRegisteredBundle(
  db: NodePgDatabase<any> | null | undefined,
  values: Omit<RegisteredBundleRow, "id">,
): Promise<void> {
  if (!db) {
    return;
  }

  const [existing] = await db
    .select()
    .from(tenantRuntimeBundles)
    .where(
      and(
        eq(tenantRuntimeBundles.runtimeFamily, values.runtimeFamily),
        eq(tenantRuntimeBundles.bundleKind, values.bundleKind),
        eq(tenantRuntimeBundles.slug, values.slug),
      ),
    )
    .limit(1);

  if (existing) {
    await db
      .update(tenantRuntimeBundles)
      .set({
        tenantId: values.tenantId,
        displayName: values.displayName,
        description: values.description,
        sourceType: values.sourceType,
        sourceRef: values.sourceRef,
        installPath: values.installPath,
        homepageUrl: values.homepageUrl,
        metadata: values.metadata,
        isShared: values.isShared,
        isActive: values.isActive,
        updatedAt: new Date(),
      })
      .where(eq(tenantRuntimeBundles.id, existing.id));
    return;
  }

  await db.insert(tenantRuntimeBundles).values(values);
}

function copyBundleFromLocalPath(sourceRef: string, stagingDir: string): void {
  const sourcePath = resolve(sourceRef.trim());
  if (!existsSync(sourcePath) || !statSync(sourcePath).isDirectory()) {
    throw new Error(`Bundle path does not exist: ${sourcePath}`);
  }
  cpSync(sourcePath, stagingDir, { recursive: true });
}

async function downloadGithubDirectory(
  ref: GithubPathRef,
  destination: string,
): Promise<void> {
  const contentsUrl = `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/${ref.path}?ref=${encodeURIComponent(ref.ref)}`;
  const response = await fetch(contentsUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "ticket-to-pr-admin",
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch bundle contents: HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error("Bundle source must resolve to a directory");
  }

  for (const item of payload) {
    if (!item || typeof item.type !== "string" || typeof item.name !== "string") {
      continue;
    }

    if (item.type === "dir" && typeof item.path === "string") {
      const childDest = join(destination, item.name);
      mkdirSync(childDest, { recursive: true });
      await downloadGithubDirectory(
        {
          owner: ref.owner,
          repo: ref.repo,
          ref: ref.ref,
          path: item.path,
        },
        childDest,
      );
      continue;
    }

    if (item.type === "file" && typeof item.download_url === "string") {
      const fileResponse = await fetch(item.download_url, {
        headers: { "User-Agent": "ticket-to-pr-admin" },
      });
      if (!fileResponse.ok) {
        throw new Error(`Failed to download ${item.name}: HTTP ${fileResponse.status}`);
      }
      const content = await fileResponse.text();
      writeFileSync(join(destination, item.name), content, "utf8");
    }
  }
}

function parseGithubTreeUrl(url: string): GithubPathRef {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error("GitHub bundle URL is invalid");
  }

  if (parsed.hostname !== "github.com") {
    throw new Error("Bundle URL must be a github.com tree URL");
  }

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length < 5 || parts[2] !== "tree") {
    throw new Error("Bundle URL must point to a GitHub tree path");
  }

  const [owner, repo, _tree, ref, ...pathParts] = parts;
  if (!owner || !repo || !ref || pathParts.length === 0) {
    throw new Error("GitHub bundle URL is missing a repo path");
  }

  return {
    owner,
    repo,
    ref,
    path: pathParts.join("/"),
  };
}

function inferRuntimeBundleSourceType(sourceRef: string): RuntimeBundleSourceType {
  const trimmed = sourceRef.trim();
  if (!trimmed) {
    throw new Error("Bundle source is required");
  }
  if (/^https:\/\/github\.com\//.test(trimmed)) {
    return "github_url";
  }
  return "local_path";
}

function normalizeRuntimeBundleSlug(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("Bundle slug is required");
  }
  if (!/^[a-z0-9][a-z0-9-_]*$/i.test(trimmed)) {
    throw new Error("Bundle slug must use letters, numbers, dashes, or underscores");
  }
  return trimmed;
}

function normalizeFrontmatterValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function buildInlineSkillMarkdown(args: {
  slug: string;
  description: string;
  instructions: string;
  displayName: string;
}): string {
  return [
    "---",
    `name: ${JSON.stringify(args.slug)}`,
    `description: ${JSON.stringify(args.description)}`,
    "---",
    "",
    `# ${args.displayName}`,
    "",
    "## Instructions",
    args.instructions,
    "",
  ].join("\n");
}

function bundleRegistryKey(kind: RuntimeCatalogEntry["kind"], slug: string): string {
  return `${kind}:${slug}`;
}

function bundleChildDir(kind: RuntimeBundleKind): "skills" {
  return "skills";
}
