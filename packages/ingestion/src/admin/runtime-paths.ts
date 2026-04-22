import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import type { Config } from "../config.js";

const DEFAULT_CODEX_BUNDLE_HOME = resolve(
  homedir(),
  ".ticket-to-pr",
  "runtime-bundles",
  "codex",
);
const DEFAULT_LOCAL_CODEX_HOME = resolve(homedir(), ".codex");

export function resolveManagedCodexBundleHome(
  config: Pick<Config, "CODEX_BUNDLE_HOME">,
): string {
  const configured = config.CODEX_BUNDLE_HOME?.trim();
  return resolve(configured || DEFAULT_CODEX_BUNDLE_HOME);
}

export function resolveCodexCatalogRoots(
  config: Pick<Config, "CODEX_HOME_TEMPLATE" | "CODEX_BUNDLE_HOME">,
): string[] {
  const managedHome = resolveManagedCodexBundleHome(config);
  const roots = [managedHome];
  const configuredHome = config.CODEX_HOME_TEMPLATE?.trim();
  if (configuredHome) {
    const resolvedHome = resolve(configuredHome);
    if (resolvedHome !== managedHome) {
      roots.push(resolvedHome);
    }
  } else if (existsSync(DEFAULT_LOCAL_CODEX_HOME) && DEFAULT_LOCAL_CODEX_HOME !== managedHome) {
    roots.push(DEFAULT_LOCAL_CODEX_HOME);
  }
  return roots;
}

