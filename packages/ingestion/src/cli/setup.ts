import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { IntegrationId } from "../integrations/types.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import type { GitHubProvider } from "../integrations/github/provider.js";
import type { ZendeskProvider } from "../integrations/zendesk/provider.js";
import type { GChatProvider } from "../integrations/gchat/provider.js";
import type { CodexProvider } from "../integrations/codex/provider.js";
import type { ClaudeCodeProvider } from "../integrations/claude-code/provider.js";
import type { OpenCodeProvider } from "../integrations/opencode/provider.js";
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
import { runCodexFlow } from "./flows/codex.js";
import { runClaudeCodeFlow } from "./flows/claude-code.js";
import { runOpenCodeFlow } from "./flows/opencode.js";
import { tenants } from "../db/schema.js";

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

  // Coding agent selection
  const { select } = await import("@inquirer/prompts");
  const codingAgent = await select<"codex" | "claude_code" | "opencode" | "skip">({
    message: "Select a coding agent:",
    choices: [
      { name: "Codex (OpenAI)", value: "codex" },
      { name: "Claude Code (Anthropic)", value: "claude_code" },
      { name: "OpenCode", value: "opencode" },
      { name: "Skip for now", value: "skip" },
    ],
  });

  if (codingAgent !== "skip") {
    let agentResult = { configured: false };

    switch (codingAgent) {
      case "codex": {
        const provider = registry.get("codex") as CodexProvider | undefined;
        if (provider) {
          agentResult = await runCodexFlow(provider, credentialResolver, tenantId);
        } else {
          error("Codex provider not found");
        }
        break;
      }
      case "claude_code": {
        const provider = registry.get("claude_code") as ClaudeCodeProvider | undefined;
        if (provider) {
          agentResult = await runClaudeCodeFlow(provider, credentialResolver, tenantId);
        } else {
          error("Claude Code provider not found");
        }
        break;
      }
      case "opencode": {
        const provider = registry.get("opencode") as OpenCodeProvider | undefined;
        if (provider) {
          agentResult = await runOpenCodeFlow(provider, credentialResolver, tenantId);
        } else {
          error("OpenCode provider not found");
        }
        break;
      }
    }

    if (agentResult.configured) {
      // Set as active coding agent on tenant
      await db
        .update(tenants)
        .set({ activeCodingAgent: codingAgent, updatedAt: new Date() })
        .where(eq(tenants.tenantId, tenantId));

      results.push({
        id: codingAgent as IntegrationId,
        name: registry.get(codingAgent as IntegrationId)?.manifest.name ?? codingAgent,
        status: "configured",
        detail: "Active coding agent",
      });
    } else {
      results.push({
        id: codingAgent as IntegrationId,
        name: registry.get(codingAgent as IntegrationId)?.manifest.name ?? codingAgent,
        status: "error",
      });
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

  // Coding agent (non-interactive)
  const codingAgentEnv = config.CODING_AGENT;
  const agentMap: Record<string, { id: IntegrationId; name: string; envKey: string | undefined }> = {
    codex: { id: "codex", name: "Codex", envKey: config.CODEX_API_KEY ?? config.OPENAI_API_KEY },
    claude: { id: "claude_code", name: "Claude Code", envKey: config.ANTHROPIC_API_KEY_AGENT ?? config.ANTHROPIC_API_KEY },
    opencode: { id: "opencode", name: "OpenCode", envKey: config.OPENCODE_API_KEY },
  };

  if (codingAgentEnv && agentMap[codingAgentEnv]) {
    const agent = agentMap[codingAgentEnv];
    if (agent.envKey) {
      const credentials: Record<string, string> = { apiKey: agent.envKey, authMethod: "api_key" };
      await credentialResolver.store(agent.id, tenantId, credentials);

      // Set active coding agent
      await _db
        .update(tenants)
        .set({ activeCodingAgent: agent.id, updatedAt: new Date() })
        .where(eq(tenants.tenantId, tenantId));

      success(`${agent.name} credentials stored and set as active coding agent`);
      results.push({ id: agent.id, name: agent.name, status: "configured", detail: "Active coding agent" });
    } else {
      error(`CODING_AGENT=${codingAgentEnv} but no API key found in environment`);
      results.push({ id: agent.id, name: agent.name, status: "error" });
    }
  }

  summary(results);
}
