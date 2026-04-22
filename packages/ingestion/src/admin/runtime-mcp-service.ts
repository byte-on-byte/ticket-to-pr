import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type { Config } from "../config.js";
import { tenantRuntimeBundles } from "../db/schema.js";
import type { RuntimeCatalogEntry } from "./runtime-catalog-types.js";
import { resolveCodexCatalogRoots, resolveManagedCodexBundleHome } from "./runtime-paths.js";

type RuntimeMcpSourceType = "openai_preset" | "custom";

type RuntimeMcpDefinition = {
  slug: string;
  displayName: string;
  description?: string | null;
  transport: "http" | "stdio";
  config: Record<string, unknown>;
  source: RuntimeCatalogEntry["source"];
  sourceRef?: string | null;
  homepageUrl?: string | null;
  metadata?: Record<string, unknown>;
};

type RegistryRemote = {
  type?: string;
  url?: string;
};

type RegistryPackage = {
  registryType?: string;
  identifier?: string;
  version?: string;
  transport?: {
    type?: string;
  };
};

type RegistryServerRecord = {
  name?: string;
  description?: string;
  repository?: {
    url?: string;
  };
  remotes?: RegistryRemote[];
  packages?: RegistryPackage[];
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

const FEATURED_MCP_PRESETS: RuntimeMcpDefinition[] = [
  {
    slug: "openaiDeveloperDocs",
    displayName: "OpenAI Developer Docs",
    description: "Search and read OpenAI developer docs through the public Docs MCP server.",
    transport: "http",
    config: {
      url: "https://developers.openai.com/mcp",
    },
    source: "openai_preset",
    sourceRef: "openaiDeveloperDocs",
    homepageUrl: "https://developers.openai.com/learn/docs-mcp",
    metadata: {
      provider: "OpenAI",
      preset: true,
    },
  },
  {
    slug: "playwright",
    displayName: "Playwright Browser",
    description: "Headless browser automation via Playwright MCP for web validation and UI tasks.",
    transport: "stdio",
    config: {
      command: "npx",
      args: ["-y", "@playwright/mcp", "--headless"],
    },
    source: "openai_preset",
    sourceRef: "playwright",
    homepageUrl: "https://github.com/microsoft/playwright-mcp",
    metadata: {
      provider: "Microsoft",
      preset: true,
    },
  },
];

const MCP_REGISTRY_API = "https://registry.modelcontextprotocol.io/v0/servers";

export async function getRuntimeMcpCatalog(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  tenantId?: string,
): Promise<RuntimeCatalogEntry[]> {
  const installed = applyRegistryMetadata(
    listInstalledRuntimeMcpDefinitions(config),
    await listRegisteredMcpRows(db, tenantId),
  );
  const installedSlugs = new Set(installed.map((entry) => entry.slug));
  const availablePresets = FEATURED_MCP_PRESETS
    .filter((entry) => !installedSlugs.has(entry.slug))
    .map((entry) => toCatalogEntry(entry, "available"));

  return [...installed, ...availablePresets].sort((left, right) => left.name.localeCompare(right.name));
}

export async function installRuntimeMcpServer(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  args: {
    tenantId: string;
    sourceType: RuntimeMcpSourceType;
    presetSlug?: string;
    definition?: {
      slug: string;
      displayName: string;
      description?: string | null;
      transport: "http" | "stdio";
      config: Record<string, unknown>;
      homepageUrl?: string | null;
      metadata?: Record<string, unknown>;
    };
  },
): Promise<RuntimeCatalogEntry> {
  const definition = resolveInstallDefinition(args);
  const managedHome = resolveManagedCodexBundleHome(config);
  const targetDir = join(managedHome, "mcp-servers");
  const targetPath = join(targetDir, `${definition.slug}.json`);

  mkdirSync(targetDir, { recursive: true });
  rmSync(targetPath, { force: true });
  writeFileSync(targetPath, JSON.stringify(definition, null, 2), "utf8");

  await upsertRegisteredMcpRow(db, {
    tenantId: definition.source === "openai_preset" ? null : args.tenantId,
    runtimeFamily: "codex",
    bundleKind: "mcp_server",
    slug: definition.slug,
    displayName: definition.displayName,
    description: definition.description ?? null,
    sourceType: args.sourceType,
    sourceRef: definition.sourceRef ?? definition.slug,
    installPath: targetPath,
    homepageUrl: definition.homepageUrl ?? null,
    metadata: {
      transport: definition.transport,
      ...(definition.metadata ?? {}),
    },
    isShared: definition.source === "openai_preset",
    isActive: true,
  });

  return toCatalogEntry(definition, "installed");
}

export async function searchRuntimeMcpRegistry(query: string): Promise<RuntimeCatalogEntry[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    return [];
  }

  try {
    const response = await fetch(`${MCP_REGISTRY_API}?search=${encodeURIComponent(trimmed)}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "ticket-to-pr-admin",
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const payload = await response.json() as { servers?: Array<{ server?: RegistryServerRecord }> };
    const seen = new Set<string>();
    const entries: RuntimeCatalogEntry[] = [];
    for (const item of payload.servers ?? []) {
      const server = item?.server;
      if (!server || typeof server.name !== "string") {
        continue;
      }
      const definition = deriveRegistryInstallDefinition(server);
      if (!definition) {
        continue;
      }
      const slug = deriveRegistrySlug(server.name);
      if (seen.has(slug)) {
        continue;
      }
      seen.add(slug);
      entries.push({
        slug,
        name: server.name,
        description: server.description ?? null,
        kind: "mcp_server",
        source: "mcp_registry",
        installState: "available",
        sourceRef: server.name,
        homepageUrl: server.repository?.url ?? null,
        metadata: {
          definition,
          registryName: server.name,
          transport: definition.transport,
        },
      });
    }

    return entries.slice(0, 8);
  } catch {
    return [];
  }
}

export async function ensureManagedRuntimeMcpServersInstalled(
  db: NodePgDatabase<any> | null | undefined,
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
  args: {
    tenantId: string;
    mcpServers?: string[];
  },
): Promise<void> {
  const installedBySlug = new Map(
    listInstalledRuntimeMcpDefinitions(config)
      .filter((entry) => entry.source === "managed")
      .map((entry) => [entry.slug, entry]),
  );
  const discoveredBySlug = new Map(
    listConfiguredRuntimeMcpDefinitions(config)
      .map((entry) => [entry.slug, entry]),
  );
  const featuredBySlug = new Map(
    FEATURED_MCP_PRESETS.map((entry) => [entry.slug, entry]),
  );

  for (const slug of args.mcpServers || []) {
    if (installedBySlug.has(slug)) {
      continue;
    }
    const definition = discoveredBySlug.get(slug) ?? featuredBySlug.get(slug);
    if (!definition) {
      throw new Error(`Unknown MCP server: ${slug}`);
    }
    await installRuntimeMcpServer(db, config, {
      tenantId: args.tenantId,
      sourceType: definition.source === "openai_preset" ? "openai_preset" : "custom",
      definition: {
        slug: definition.slug,
        displayName: definition.displayName,
        description: definition.description ?? null,
        transport: definition.transport,
        config: definition.config,
        homepageUrl: definition.homepageUrl ?? null,
        metadata: definition.metadata ?? {},
      },
    });
  }
}

type InstalledMcpRecord = RuntimeCatalogEntry & {
  installPath: string;
  config?: Record<string, unknown>;
};

function listInstalledRuntimeMcpDefinitions(
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
): InstalledMcpRecord[] {
  const managedHome = resolveManagedCodexBundleHome(config);
  const roots = resolveCodexCatalogRoots(config);
  const entries = new Map<string, InstalledMcpRecord>();

  for (const root of roots) {
    const source = root === managedHome ? "managed" : "configured_home";
    for (const entry of listMcpDefinitionsForRoot(root, source)) {
      if (!entries.has(entry.slug)) {
        entries.set(entry.slug, entry);
      }
    }
  }

  return [...entries.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function listConfiguredRuntimeMcpDefinitions(
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
): RuntimeMcpDefinition[] {
  const managedHome = resolveManagedCodexBundleHome(config);
  return resolveCodexCatalogRoots(config)
    .filter((root) => root !== managedHome)
    .flatMap((root) => listMcpDefinitionsForRoot(root, "configured_home").map(toDefinitionFromInstalled));
}

function deriveRegistryInstallDefinition(server: RegistryServerRecord): RuntimeMcpDefinition | null {
  const registryName = server.name;
  if (typeof registryName !== "string" || !registryName.trim()) {
    return null;
  }

  const remote = (server.remotes ?? []).find(
    (candidate) => typeof candidate?.url === "string" && candidate.url.trim(),
  );
  if (remote?.url) {
    return {
      slug: deriveRegistrySlug(registryName),
      displayName: registryName,
      description: server.description ?? null,
      transport: "http",
      config: { url: remote.url.trim() },
      source: "custom",
      sourceRef: registryName,
      homepageUrl: server.repository?.url ?? null,
      metadata: { registryName },
    };
  }

  const pkg = (server.packages ?? []).find(
    (candidate) => typeof candidate?.identifier === "string" && candidate.identifier.trim(),
  );
  if (!pkg?.identifier) {
    return null;
  }

  if (pkg.registryType === "npm") {
    return {
      slug: deriveRegistrySlug(registryName),
      displayName: registryName,
      description: server.description ?? null,
      transport: "stdio",
      config: {
        command: "npx",
        args: ["-y", buildRegistryPackageSpecifier(pkg.identifier, pkg.version)],
      },
      source: "custom",
      sourceRef: registryName,
      homepageUrl: server.repository?.url ?? null,
      metadata: { registryName, packageManager: "npm" },
    };
  }

  if (pkg.registryType === "pypi") {
    return {
      slug: deriveRegistrySlug(registryName),
      displayName: registryName,
      description: server.description ?? null,
      transport: "stdio",
      config: {
        command: "uvx",
        args: [buildRegistryPythonSpecifier(pkg.identifier, pkg.version)],
      },
      source: "custom",
      sourceRef: registryName,
      homepageUrl: server.repository?.url ?? null,
      metadata: { registryName, packageManager: "pypi" },
    };
  }

  return null;
}

function buildRegistryPackageSpecifier(identifier: string, version?: string): string {
  return version?.trim() ? `${identifier}@${version.trim()}` : identifier;
}

function buildRegistryPythonSpecifier(identifier: string, version?: string): string {
  return version?.trim() ? `${identifier}==${version.trim()}` : identifier;
}

function deriveRegistrySlug(name: string): string {
  const lastSegment = name.split("/").pop() || name;
  return lastSegment
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function listMcpDefinitionsForRoot(
  codexHome: string,
  source: "managed" | "configured_home",
): InstalledMcpRecord[] {
  const records = new Map<string, InstalledMcpRecord>();

  const descriptorRoot = resolve(codexHome, "mcp-servers");
  if (existsSync(descriptorRoot) && statSync(descriptorRoot).isDirectory()) {
    for (const file of readdirSync(descriptorRoot, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) {
        continue;
      }
      const descriptorPath = join(descriptorRoot, file.name);
      const definition = readDefinitionFile(descriptorPath, source);
      if (definition && !records.has(definition.slug)) {
        records.set(definition.slug, definition);
      }
    }
  }

  const configPath = resolve(codexHome, "config.toml");
  if (existsSync(configPath) && statSync(configPath).isFile()) {
    for (const definition of parseCodexMcpConfig(readFileSync(configPath, "utf8"), source)) {
      if (!records.has(definition.slug)) {
        records.set(definition.slug, definition);
      }
    }
  }

  return [...records.values()];
}

function readDefinitionFile(path: string, source: "managed" | "configured_home"): InstalledMcpRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RuntimeMcpDefinition>;
    if (!parsed.slug || !parsed.displayName || !parsed.transport || !parsed.config) {
      return null;
    }
    return {
      slug: parsed.slug,
      name: parsed.displayName,
      description: parsed.description ?? null,
      kind: "mcp_server",
      source,
      installState: "installed",
      sourceRef: parsed.sourceRef ?? null,
      homepageUrl: parsed.homepageUrl ?? null,
      metadata: {
        transport: parsed.transport,
        ...(parsed.metadata ?? {}),
      },
      installPath: path,
      config: parsed.config,
    };
  } catch {
    return null;
  }
}

function parseCodexMcpConfig(
  contents: string,
  source: "managed" | "configured_home",
): InstalledMcpRecord[] {
  const entries: InstalledMcpRecord[] = [];
  let currentSlug: string | null = null;
  let currentConfig: Record<string, unknown> = {};

  const flush = () => {
    if (!currentSlug || Object.keys(currentConfig).length === 0) {
      return;
    }
    entries.push({
      slug: currentSlug,
      name: currentSlug,
      description: null,
      kind: "mcp_server",
      source,
      installState: "installed",
      sourceRef: null,
      homepageUrl: null,
      metadata: {
        transport: typeof currentConfig.command === "string" ? "stdio" : "http",
      },
      installPath: "",
      config: { ...currentConfig },
    });
  };

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const sectionMatch = line.match(/^\[mcp_servers\.(.+)\]$/);
    if (sectionMatch) {
      flush();
      currentSlug = sectionMatch[1].replace(/^"(.*)"$/, "$1");
      currentConfig = {};
      continue;
    }

    if (!currentSlug) {
      continue;
    }

    const keyValueMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!keyValueMatch) {
      continue;
    }
    currentConfig[keyValueMatch[1]] = parseTomlScalar(keyValueMatch[2]);
  }

  flush();
  return entries.map((entry) => ({
    ...entry,
    installPath: "",
  }));
}

function parseTomlScalar(rawValue: string): unknown {
  const value = rawValue.trim();
  if (value.startsWith("\"") && value.endsWith("\"")) {
    return value.slice(1, -1);
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (!inner) {
      return [];
    }
    return inner
      .split(",")
      .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
      .filter(Boolean);
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return value;
}

function resolveInstallDefinition(args: {
  sourceType: RuntimeMcpSourceType;
  presetSlug?: string;
  definition?: {
    slug: string;
    displayName: string;
    description?: string | null;
    transport: "http" | "stdio";
    config: Record<string, unknown>;
    homepageUrl?: string | null;
    metadata?: Record<string, unknown>;
  };
}): RuntimeMcpDefinition {
  if (args.sourceType === "openai_preset") {
    const preset = FEATURED_MCP_PRESETS.find((entry) => entry.slug === args.presetSlug);
    if (!preset) {
      throw new Error(`Unknown MCP preset: ${args.presetSlug ?? ""}`);
    }
    return preset;
  }

  const definition = args.definition;
  if (!definition) {
    throw new Error("MCP definition is required");
  }
  const slug = normalizeMcpSlug(definition.slug);
  if (!slug) {
    throw new Error("MCP slug is required");
  }
  if (!definition.displayName?.trim()) {
    throw new Error("MCP displayName is required");
  }
  if (definition.transport === "http" && typeof definition.config.url !== "string") {
    throw new Error("HTTP MCP servers require config.url");
  }
  if (definition.transport === "stdio" && typeof definition.config.command !== "string") {
    throw new Error("stdio MCP servers require config.command");
  }

  return {
    slug,
    displayName: definition.displayName.trim(),
    description: definition.description?.trim() || null,
    transport: definition.transport,
    config: definition.config,
    source: "custom",
    sourceRef: slug,
    homepageUrl: definition.homepageUrl?.trim() || null,
    metadata: definition.metadata ?? {},
  };
}

function normalizeMcpSlug(value: string): string {
  return value.trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "");
}

function toDefinitionFromInstalled(entry: InstalledMcpRecord): RuntimeMcpDefinition {
  return {
    slug: entry.slug,
    displayName: entry.name,
    description: entry.description ?? null,
    transport: (entry.metadata?.transport as "http" | "stdio") || "http",
    config: entry.config ?? {},
    source: entry.source,
    sourceRef: entry.sourceRef ?? null,
    homepageUrl: entry.homepageUrl ?? null,
    metadata: entry.metadata ?? {},
  };
}

function toCatalogEntry(
  definition: RuntimeMcpDefinition,
  installState: RuntimeCatalogEntry["installState"],
): RuntimeCatalogEntry {
  return {
    slug: definition.slug,
    name: definition.displayName,
    description: definition.description ?? null,
    kind: "mcp_server",
    source: definition.source,
    installState,
    sourceRef: definition.sourceRef ?? null,
    homepageUrl: definition.homepageUrl ?? null,
    metadata: {
      transport: definition.transport,
      ...(definition.metadata ?? {}),
    },
  };
}

async function listRegisteredMcpRows(
  db: NodePgDatabase<any> | null | undefined,
  tenantId?: string,
): Promise<Map<string, RegisteredBundleRow>> {
  if (!db) {
    return new Map();
  }

  const tenantScope = tenantId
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
        eq(tenantRuntimeBundles.bundleKind, "mcp_server"),
        eq(tenantRuntimeBundles.isActive, true),
        tenantScope,
      ),
    )
    .orderBy(asc(tenantRuntimeBundles.slug));

  return new Map(
    rows.map((row) => [row.slug as string, row as RegisteredBundleRow]),
  );
}

function applyRegistryMetadata(
  entries: InstalledMcpRecord[],
  rows: Map<string, RegisteredBundleRow>,
): RuntimeCatalogEntry[] {
  return entries.map((entry) => {
    const row = rows.get(entry.slug);
    if (!row) {
      return {
        ...entry,
      };
    }
    return {
      ...entry,
      name: row.displayName || entry.name,
      description: row.description ?? entry.description ?? null,
      homepageUrl: row.homepageUrl ?? entry.homepageUrl ?? null,
      sourceRef: row.sourceRef ?? entry.sourceRef ?? null,
      metadata: {
        ...(entry.metadata ?? {}),
        ...(row.metadata ?? {}),
      },
    };
  });
}

async function upsertRegisteredMcpRow(
  db: NodePgDatabase<any> | null | undefined,
  values: {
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
  },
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
