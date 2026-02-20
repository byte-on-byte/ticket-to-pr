import { readFileSync } from "node:fs";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import type { Config } from "../../config.js";
import { logger } from "../../shared/logger.js";

const octokitCache = new Map<number, { octokit: Octokit; expiresAt: number }>();

export function getInstallationOctokit(
  config: Config,
  installationId?: number,
): Octokit {
  const resolvedId = installationId ?? config.GITHUB_APP_INSTALLATION_ID!;

  const cached = octokitCache.get(resolvedId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.octokit;
  }

  const privateKey = readFileSync(config.GITHUB_APP_PRIVATE_KEY_PATH!, "utf-8");

  const octokit = new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: config.GITHUB_APP_ID!,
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
