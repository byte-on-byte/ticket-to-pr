import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { IntegrationId } from "../integrations/types.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import type { GitHubProvider } from "../integrations/github/provider.js";
import type { ZendeskProvider } from "../integrations/zendesk/provider.js";
import type { GChatProvider } from "../integrations/gchat/provider.js";
import {
  selectIntegrations,
  askTenantId,
  askBaseUrl,
  askEncryptionKey,
  askDatabaseUrl,
} from "./prompts.js";
import { banner, success, error, info, summary, type IntegrationSummaryItem } from "./ui.js";
import { runGitHubFlow } from "./flows/github.js";
import { runZendeskFlow } from "./flows/zendesk.js";
import { runGChatFlow } from "./flows/gchat.js";

export interface SetupOptions {
  nonInteractive?: boolean;
}

export async function runSetup(
  db: NodePgDatabase<any>,
  config: Config,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
  options: SetupOptions = {},
): Promise<void> {
  if (options.nonInteractive) {
    return runNonInteractiveSetup(db, config, registry, credentialResolver);
  }

  banner();

  // Prompt for tenant ID and base URL
  const tenantId = await askTenantId();
  const baseUrl = await askBaseUrl(config.PORT);

  // Select which integrations to configure
  const selected = await selectIntegrations();

  // Track results for summary
  const results: IntegrationSummaryItem[] = [];

  // Run each selected flow
  for (const integrationId of (["github", "zendesk", "gchat"] as IntegrationId[])) {
    if (!selected.includes(integrationId)) {
      const provider = registry.get(integrationId);
      results.push({
        id: integrationId,
        name: provider?.manifest.name ?? integrationId,
        status: "not_configured",
      });
      continue;
    }

    switch (integrationId) {
      case "github": {
        const provider = registry.get("github") as GitHubProvider | undefined;
        if (!provider) {
          error("GitHub provider not found");
          results.push({ id: "github", name: "GitHub", status: "error" });
          break;
        }
        const result = await runGitHubFlow(provider, credentialResolver, tenantId, baseUrl);
        results.push({
          id: "github",
          name: "GitHub",
          status: result.configured ? "configured" : "error",
          detail: result.appId ? `App ID: ${result.appId}` : undefined,
        });
        break;
      }

      case "zendesk": {
        const provider = registry.get("zendesk") as ZendeskProvider | undefined;
        if (!provider) {
          error("Zendesk provider not found");
          results.push({ id: "zendesk", name: "Zendesk", status: "error" });
          break;
        }
        const result = await runZendeskFlow(provider, credentialResolver, tenantId, baseUrl);
        results.push({
          id: "zendesk",
          name: "Zendesk",
          status: result.configured ? "configured" : "error",
          detail: result.subdomain ? `${result.subdomain}.zendesk.com` : undefined,
        });
        break;
      }

      case "gchat": {
        const provider = registry.get("gchat") as GChatProvider | undefined;
        if (!provider) {
          error("Google Chat provider not found");
          results.push({ id: "gchat", name: "Google Chat", status: "error" });
          break;
        }
        const result = await runGChatFlow(
          provider,
          credentialResolver,
          config,
          tenantId,
          baseUrl,
        );
        results.push({
          id: "gchat",
          name: "Google Chat",
          status: result.configured ? "configured" : "error",
          detail: result.projectId ? `project: ${result.projectId}` : undefined,
        });
        break;
      }
    }
  }

  summary(results, baseUrl);
}

/**
 * Non-interactive mode: reads all values from env vars, validates, and stores.
 */
async function runNonInteractiveSetup(
  _db: NodePgDatabase<any>,
  config: Config,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
): Promise<void> {
  const tenantId = config.ZENDESK_TENANT_ID ?? config.GCHAT_TENANT_ID ?? "default";

  info("Running in non-interactive mode");
  info(`Tenant ID: ${tenantId}`);

  const results: IntegrationSummaryItem[] = [];

  // GitHub
  if (config.GITHUB_APP_ID) {
    const credentials: Record<string, string> = {};
    if (config.GITHUB_APP_ID) credentials.appId = config.GITHUB_APP_ID;
    if (config.GITHUB_APP_PRIVATE_KEY_PATH) {
      const { readFile } = await import("node:fs/promises");
      try {
        credentials.privateKey = await readFile(config.GITHUB_APP_PRIVATE_KEY_PATH, "utf-8");
      } catch {
        error(`Could not read private key from ${config.GITHUB_APP_PRIVATE_KEY_PATH}`);
      }
    }
    if (config.GITHUB_APP_WEBHOOK_SECRET) credentials.webhookSecret = config.GITHUB_APP_WEBHOOK_SECRET;

    const provider = registry.get("github");
    if (provider?.validateCredentials) {
      const validation = await provider.validateCredentials(credentials);
      if (validation.valid) {
        await credentialResolver.store("github", tenantId, credentials);
        success(`GitHub credentials stored (App ID: ${credentials.appId})`);
        results.push({ id: "github", name: "GitHub", status: "configured", detail: `App ID: ${credentials.appId}` });
      } else {
        error(`GitHub validation failed: ${validation.error}`);
        results.push({ id: "github", name: "GitHub", status: "error" });
      }
    }
  } else {
    results.push({ id: "github", name: "GitHub", status: "not_configured" });
  }

  // Zendesk
  if (config.ZENDESK_SUBDOMAIN && config.ZENDESK_EMAIL && config.ZENDESK_API_TOKEN) {
    const credentials: Record<string, string> = {
      subdomain: config.ZENDESK_SUBDOMAIN,
      email: config.ZENDESK_EMAIL,
      apiToken: config.ZENDESK_API_TOKEN,
    };
    if (config.ZENDESK_WEBHOOK_SECRET) credentials.webhookSecret = config.ZENDESK_WEBHOOK_SECRET;

    const provider = registry.get("zendesk");
    if (provider?.validateCredentials) {
      const validation = await provider.validateCredentials(credentials);
      if (validation.valid) {
        await credentialResolver.store("zendesk", tenantId, credentials);
        success(`Zendesk credentials stored (${credentials.subdomain}.zendesk.com)`);
        results.push({ id: "zendesk", name: "Zendesk", status: "configured", detail: `${credentials.subdomain}.zendesk.com` });
      } else {
        error(`Zendesk validation failed: ${validation.error}`);
        results.push({ id: "zendesk", name: "Zendesk", status: "error" });
      }
    }
  } else {
    results.push({ id: "zendesk", name: "Zendesk", status: "not_configured" });
  }

  // GChat
  if (config.GCHAT_SERVICE_ACCOUNT_KEY_PATH || config.GCHAT_WEBHOOK_TOKEN) {
    const credentials: Record<string, string> = {};
    if (config.GCHAT_WEBHOOK_TOKEN) credentials.webhookToken = config.GCHAT_WEBHOOK_TOKEN;
    if (config.GCHAT_SERVICE_ACCOUNT_KEY_PATH) {
      const { readFile } = await import("node:fs/promises");
      try {
        credentials.serviceAccountKey = await readFile(config.GCHAT_SERVICE_ACCOUNT_KEY_PATH, "utf-8");
        const parsed = JSON.parse(credentials.serviceAccountKey);
        if (parsed.project_id) credentials.gcpProjectId = parsed.project_id;
      } catch {
        error(`Could not read service account key from ${config.GCHAT_SERVICE_ACCOUNT_KEY_PATH}`);
      }
    }

    const provider = registry.get("gchat");
    if (provider?.validateCredentials) {
      const validation = await provider.validateCredentials(credentials);
      if (validation.valid) {
        await credentialResolver.store("gchat", tenantId, credentials);
        success(`Google Chat credentials stored`);
        results.push({ id: "gchat", name: "Google Chat", status: "configured" });
      } else {
        error(`Google Chat validation failed: ${validation.error}`);
        results.push({ id: "gchat", name: "Google Chat", status: "error" });
      }
    }
  } else {
    results.push({ id: "gchat", name: "Google Chat", status: "not_configured" });
  }

  summary(results);
}
