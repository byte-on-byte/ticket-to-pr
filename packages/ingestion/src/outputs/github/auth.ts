import { readFileSync } from "node:fs";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import type { Config } from "../../config.js";
import { logger } from "../../shared/logger.js";

const octokitCache = new Map<number, { octokit: Octokit; expiresAt: number }>();

/**
 * Create an authenticated Octokit for a GitHub App installation.
 *
 * Credentials can come from:
 * 1. Explicit `credentials` parameter (DB-stored appId + PEM private key)
 * 2. Environment variables (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY_PATH)
 */
export function getInstallationOctokit(
  config: Config,
  installationId?: number,
  credentials?: { appId: string; privateKey: string },
): Octokit {
  const resolvedId = installationId ?? config.GITHUB_APP_INSTALLATION_ID!;

  const cached = octokitCache.get(resolvedId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.octokit;
  }

  // Resolve appId and privateKey: DB credentials first, then env vars
  let appId: string;
  let privateKey: string;

  if (credentials?.appId && credentials?.privateKey) {
    appId = credentials.appId;
    privateKey = credentials.privateKey;
  } else if (config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY_PATH) {
    appId = config.GITHUB_APP_ID;
    privateKey = readFileSync(config.GITHUB_APP_PRIVATE_KEY_PATH, "utf-8");
  } else {
    throw new Error(
      "GitHub App credentials not available. " +
        "Set GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY_PATH in env, or configure via admin UI.",
    );
  }

  const octokit = new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId,
      privateKey,
      installationId: resolvedId,
    },
  });

  // Cache for 50 minutes (tokens expire at 60)
  octokitCache.set(resolvedId, {
    octokit,
    expiresAt: Date.now() + 50 * 60 * 1000,
  });

  logger.info({ installationId: resolvedId }, "GitHub App Octokit created");
  return octokit;
}
