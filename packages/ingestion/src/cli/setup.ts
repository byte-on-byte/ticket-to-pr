import { eq } from "drizzle-orm";
import { select } from "@inquirer/prompts";
import chalk from "chalk";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { IntegrationId } from "../integrations/types.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import type { GitHubProvider } from "../integrations/github/provider.js";
import type { ZendeskProvider } from "../integrations/zendesk/provider.js";
import type { GChatProvider } from "../integrations/gchat/provider.js";
import type { SlackProvider } from "../integrations/slack/provider.js";
import type { CodexProvider } from "../integrations/codex/provider.js";
import type { ClaudeCodeProvider } from "../integrations/claude-code/provider.js";
import type { OpenCodeProvider } from "../integrations/opencode/provider.js";
import {
  askTenantId,
  askBaseUrl,
} from "./prompts.js";
import { banner, success, error, info, summary, type IntegrationSummaryItem } from "./ui.js";
import { runGitHubFlow } from "./flows/github.js";
import { runZendeskFlow } from "./flows/zendesk.js";
import { runGChatFlow } from "./flows/gchat.js";
import { runSlackFlow } from "./flows/slack.js";
import { runCodexFlow } from "./flows/codex.js";
import { runClaudeCodeFlow } from "./flows/claude-code.js";
import { runOpenCodeFlow } from "./flows/opencode.js";
import { runEnvironmentFlow } from "./flows/environment.js";
import { tenants, environmentConfigs } from "../db/schema.js";

export interface SetupOptions {
  nonInteractive?: boolean;
}

type MenuChoice =
  | "github"
  | "zendesk"
  | "gchat"
  | "slack"
  | "coding_agent"
  | "environment"
  | "done";

interface MenuItemStatus {
  configured: boolean;
  detail?: string;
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

  // Track what's been configured
  const configured: Record<string, MenuItemStatus> = {};

  // Menu loop — configure one thing at a time, return to menu
  let firstLoop = true;
  while (true) {
    const message = firstLoop
      ? "What would you like to configure?"
      : "What would you like to configure next?";
    firstLoop = false;

    const choice = await select<MenuChoice>({
      message,
      choices: [
        {
          name: formatMenuItem("GitHub", "Create a GitHub App for PR creation", configured.github),
          value: "github" as MenuChoice,
        },
        {
          name: formatMenuItem("Zendesk", "Connect Zendesk for ticket ingestion", configured.zendesk),
          value: "zendesk" as MenuChoice,
        },
        {
          name: formatMenuItem("Google Chat", "Connect Google Chat for ticket ingestion", configured.gchat),
          value: "gchat" as MenuChoice,
        },
        {
          name: formatMenuItem("Slack", "Connect Slack for ticket ingestion", configured.slack),
          value: "slack" as MenuChoice,
        },
        {
          name: formatMenuItem("Coding Agent", "Select and configure a coding agent", configured.coding_agent),
          value: "coding_agent" as MenuChoice,
        },
        {
          name: formatMenuItem("Dev Environment", "Configure where the agent runs", configured.environment),
          value: "environment" as MenuChoice,
        },
        {
          name: chalk.dim("─── Finish setup"),
          value: "done" as MenuChoice,
        },
      ],
    });

    if (choice === "done") break;

    switch (choice) {
      case "github": {
        const provider = registry.get("github") as GitHubProvider | undefined;
        if (!provider) {
          error("GitHub provider not found");
          break;
        }
        const result = await runGitHubFlow(provider, credentialResolver, tenantId, baseUrl);
        if (result.configured) {
          configured.github = { configured: true, detail: result.appId ? `App ID: ${result.appId}` : undefined };
        }
        break;
      }

      case "zendesk": {
        const provider = registry.get("zendesk") as ZendeskProvider | undefined;
        if (!provider) {
          error("Zendesk provider not found");
          break;
        }
        const result = await runZendeskFlow(provider, credentialResolver, tenantId, baseUrl);
        if (result.configured) {
          configured.zendesk = { configured: true, detail: result.subdomain ? `${result.subdomain}.zendesk.com` : undefined };
        }
        break;
      }

      case "gchat": {
        const provider = registry.get("gchat") as GChatProvider | undefined;
        if (!provider) {
          error("Google Chat provider not found");
          break;
        }
        const result = await runGChatFlow(provider, credentialResolver, config, tenantId, baseUrl);
        if (result.configured) {
          configured.gchat = { configured: true, detail: result.projectId ? `project: ${result.projectId}` : undefined };
        }
        break;
      }

      case "slack": {
        const provider = registry.get("slack") as SlackProvider | undefined;
        if (!provider) {
          error("Slack provider not found");
          break;
        }
        const result = await runSlackFlow(provider, credentialResolver, tenantId, baseUrl);
        if (result.configured) {
          configured.slack = { configured: true, detail: result.team ? `workspace: ${result.team}` : undefined };
        }
        break;
      }

      case "coding_agent": {
        const agentChoice = await select<"codex" | "claude_code" | "opencode">({
          message: "Which coding agent?",
          choices: [
            { name: "Codex (OpenAI)", value: "codex" },
            { name: "Claude Code (Anthropic)", value: "claude_code" },
            { name: "OpenCode", value: "opencode" },
          ],
        });

        let agentResult = { configured: false };

        switch (agentChoice) {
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
          await db
            .update(tenants)
            .set({ activeCodingAgent: agentChoice, updatedAt: new Date() })
            .where(eq(tenants.tenantId, tenantId));

          const agentName = registry.get(agentChoice as IntegrationId)?.manifest.name ?? agentChoice;
          configured.coding_agent = { configured: true, detail: agentName };
        }
        break;
      }

      case "environment": {
        const envResult = await runEnvironmentFlow(db, tenantId);
        if (envResult.configured) {
          configured.environment = {
            configured: true,
            detail: envResult.backend ? `${envResult.name} (${envResult.backend})` : undefined,
          };
        }
        break;
      }
    }
  }

  // Build summary
  const results: IntegrationSummaryItem[] = [
    { id: "github", name: "GitHub", status: configured.github?.configured ? "configured" : "not_configured", detail: configured.github?.detail },
    { id: "zendesk", name: "Zendesk", status: configured.zendesk?.configured ? "configured" : "not_configured", detail: configured.zendesk?.detail },
    { id: "gchat", name: "Google Chat", status: configured.gchat?.configured ? "configured" : "not_configured", detail: configured.gchat?.detail },
    { id: "slack", name: "Slack", status: configured.slack?.configured ? "configured" : "not_configured", detail: configured.slack?.detail },
  ];

  if (configured.coding_agent) {
    results.push({
      id: "codex" as IntegrationId, // placeholder
      name: "Coding Agent",
      status: "configured",
      detail: configured.coding_agent.detail,
    });
  }
  if (configured.environment) {
    results.push({
      id: "codex" as IntegrationId, // placeholder
      name: "Dev Environment",
      status: "configured",
      detail: configured.environment.detail,
    });
  }

  summary(results, baseUrl);
}

function formatMenuItem(
  name: string,
  description: string,
  status?: MenuItemStatus,
): string {
  const label = name.padEnd(16);
  if (status?.configured) {
    const detail = status.detail ? ` (${status.detail})` : "";
    return `${label}${chalk.green("✔")} configured${chalk.gray(detail)}`;
  }
  return `${label}${chalk.gray(`— ${description}`)}`;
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
  const tenantId = config.ZENDESK_TENANT_ID ?? config.GCHAT_TENANT_ID ?? config.SLACK_TENANT_ID ?? "default";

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

  // Slack
  if (config.SLACK_BOT_TOKEN && config.SLACK_SIGNING_SECRET) {
    const credentials: Record<string, string> = {
      botToken: config.SLACK_BOT_TOKEN,
      signingSecret: config.SLACK_SIGNING_SECRET,
    };

    const provider = registry.get("slack");
    if (provider?.validateCredentials) {
      const validation = await provider.validateCredentials(credentials);
      if (validation.valid) {
        await credentialResolver.store("slack", tenantId, credentials);
        success("Slack credentials stored");
        results.push({ id: "slack", name: "Slack", status: "configured" });
      } else {
        error(`Slack validation failed: ${validation.error}`);
        results.push({ id: "slack", name: "Slack", status: "error" });
      }
    }
  } else {
    results.push({ id: "slack", name: "Slack", status: "not_configured" });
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

  // Environment (non-interactive)
  const envBackend = config.DEFAULT_ENVIRONMENT_BACKEND;
  if (envBackend) {
    const validBackends = ["local", "docker", "ssh", "e2b"];
    if (!validBackends.includes(envBackend)) {
      error(`Invalid DEFAULT_ENVIRONMENT_BACKEND: ${envBackend}`);
    } else {
      const envConfig: Record<string, unknown> = {};
      const nameMap: Record<string, string> = {
        local: "Local Dev",
        docker: "Docker Dev",
        ssh: "SSH Remote",
        e2b: "E2B Cloud",
      };

      if (envBackend === "ssh") {
        if (!config.SSH_HOST) {
          error("SSH backend requires SSH_HOST");
        } else {
          envConfig.host = config.SSH_HOST;
          if (config.SSH_PORT) envConfig.port = config.SSH_PORT;
          if (config.SSH_USERNAME) envConfig.username = config.SSH_USERNAME;
          if (config.SSH_PRIVATE_KEY_PATH) {
            const { readFile } = await import("node:fs/promises");
            try {
              envConfig.private_key = await readFile(config.SSH_PRIVATE_KEY_PATH, "utf-8");
            } catch {
              error(`Could not read SSH key from ${config.SSH_PRIVATE_KEY_PATH}`);
            }
          }
        }
      } else if (envBackend === "e2b") {
        if (!config.E2B_API_KEY) {
          error("E2B backend requires E2B_API_KEY");
        } else {
          envConfig.api_key = config.E2B_API_KEY;
          if (config.E2B_TEMPLATE_ID) envConfig.template_id = config.E2B_TEMPLATE_ID;
        }
      } else if (envBackend === "docker") {
        if (config.DOCKER_IMAGE) envConfig.image = config.DOCKER_IMAGE;
        if (config.DOCKER_MEMORY_MB) envConfig.memory_mb = config.DOCKER_MEMORY_MB;
      }

      // Only insert if we didn't hit a required-field error
      const hasRequiredFields =
        envBackend === "ssh" ? !!envConfig.host :
        envBackend === "e2b" ? !!envConfig.api_key :
        true;

      if (hasRequiredFields) {
        // Unset existing defaults
        const existing = await _db
          .select()
          .from(environmentConfigs)
          .where(eq(environmentConfigs.tenantId, tenantId));
        for (const cfg of existing) {
          if (cfg.isDefault) {
            await _db
              .update(environmentConfigs)
              .set({ isDefault: false, updatedAt: new Date() })
              .where(eq(environmentConfigs.id, cfg.id));
          }
        }

        await _db.insert(environmentConfigs).values({
          tenantId,
          backend: envBackend,
          name: nameMap[envBackend] || envBackend,
          config: envConfig,
          capabilities: [],
          isDefault: true,
        });
        success(`${nameMap[envBackend]} environment configured as default`);
        results.push({ id: "github" as IntegrationId, name: "Dev Environment", status: "configured", detail: `${nameMap[envBackend]} (${envBackend})` });
      }
    }
  }

  summary(results);
}
