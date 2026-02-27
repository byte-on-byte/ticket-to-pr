import { execFile as execFileCb, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { confirm } from "@inquirer/prompts";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { IntegrationId } from "../integrations/types.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import { banner, success, error, info, summary, renderProgress, type IntegrationSummaryItem } from "./ui.js";
import { OnboardingStateManager, createEmptyState, type OnboardingState } from "./onboarding-state.js";
import { runInfrastructureStep } from "./steps/infrastructure.js";
import { runMigrationStep } from "./steps/migration.js";
import { runBaseUrlStep } from "./steps/base-url.js";
import { runGitHubStep } from "./steps/github.js";
import { runOrchestratorStep } from "./steps/orchestrator.js";
import { runCodingAgentStep } from "./steps/coding-agent.js";
import { runWebhooksStep } from "./steps/webhooks.js";
import { runCompleteStep } from "./steps/complete.js";
import { tenants, environmentConfigs } from "../db/schema.js";

export interface SetupOptions {
  nonInteractive?: boolean;
}

/**
 * Guided 8-step onboarding flow.
 *
 * Steps 1-2 run before a DB connection is available (infrastructure + migration).
 * After step 2, the DB is connected and the flow can optionally hand off to the web UI.
 * Steps 3-8 require DB + registry.
 */
export async function runSetup(
  db: NodePgDatabase<any> | null,
  config: Config,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
  options: SetupOptions & {
    getDb?: (uri: string) => NodePgDatabase<any>;
    reloadConfig?: () => Config;
  } = {},
): Promise<void> {
  if (options.nonInteractive) {
    if (!db) {
      error("DATABASE_URL is required for non-interactive setup.");
      process.exit(1);
    }
    return runNonInteractiveSetup(db, config, registry, credentialResolver);
  }

  banner();

  const stateManager = new OnboardingStateManager();

  // Try to resume existing session
  let state = await stateManager.load();
  if (state && state.completedSteps.length > 0) {
    info(`Found existing setup session (step ${state.currentStep} of 8)`);
    const resume = await confirm({
      message: "Resume where you left off?",
      default: true,
    });
    if (!resume) {
      await stateManager.clear();
      state = null;
    }
  }

  if (!state) {
    state = createEmptyState();
  }

  renderProgress(state);

  // ── Step 1: Infrastructure ──
  if (!state.completedSteps.includes(1)) {
    state.currentStep = 1;
    await stateManager.save(state);
    await runInfrastructureStep(state);
    state.completedSteps.push(1);
    state.currentStep = 2;
    await stateManager.save(state);
    renderProgress(state);
  }

  // ── Step 2: Migration + Encryption ──
  if (!state.completedSteps.includes(2)) {
    state.currentStep = 2;
    await stateManager.save(state);
    await runMigrationStep(state);
    state.completedSteps.push(2);
    state.currentStep = 3;
    await stateManager.save(state);
    renderProgress(state);
  }

  // At this point we have DATABASE_URL — connect if not already connected
  const dbUri = state.metadata.postgresUri || config.DATABASE_URL || process.env.DATABASE_URL;
  if (!db && dbUri && options.getDb) {
    db = options.getDb(dbUri);
  }
  if (!db) {
    error("Could not connect to database. Set DATABASE_URL and re-run.");
    process.exit(1);
  }

  // Migrate state to DB
  stateManager.setDb(db);
  await stateManager.migrateToDb(db);

  // Reload config with new env vars
  if (options.reloadConfig) {
    config = options.reloadConfig();
  }

  // Start the ingestion server in the background so localhost:{PORT} is functional
  // (needed for GitHub manifest callback, webhook URL verification, etc.)
  const port = config.PORT;
  const serverAlreadyRunning = await isPortInUse(port);
  if (!serverAlreadyRunning) {
    await startIngestionServer(port, state);
  } else {
    info(`Ingestion server already running on port ${port}`);
  }

  // ── Step 3: Base URL ──
  if (!state.completedSteps.includes(3)) {
    state.currentStep = 3;
    await stateManager.save(state);
    await runBaseUrlStep(state);
    state.completedSteps.push(3);
    state.currentStep = 4;
    await stateManager.save(state);
    renderProgress(state);
  }

  // ── Step 4: GitHub ──
  if (!state.completedSteps.includes(4)) {
    state.currentStep = 4;
    await stateManager.save(state);
    await runGitHubStep(state, db, registry, credentialResolver);
    state.completedSteps.push(4);
    state.currentStep = 5;
    // Update tenant in state manager
    if (state.metadata.tenantId) {
      stateManager.setTenantId(state.metadata.tenantId);
    }
    await stateManager.save(state);
    renderProgress(state);
  }

  // ── Step 5: Orchestrator ──
  if (!state.completedSteps.includes(5)) {
    state.currentStep = 5;
    await stateManager.save(state);
    await runOrchestratorStep(state);
    state.completedSteps.push(5);
    state.currentStep = 6;
    await stateManager.save(state);
    renderProgress(state);
  }

  // ── Step 6: Coding Agent ──
  if (!state.completedSteps.includes(6)) {
    state.currentStep = 6;
    await stateManager.save(state);
    await runCodingAgentStep(state, db, registry, credentialResolver);
    state.completedSteps.push(6);
    state.currentStep = 7;
    await stateManager.save(state);
    renderProgress(state);
  }

  // ── Step 7: Webhooks ──
  if (!state.completedSteps.includes(7)) {
    state.currentStep = 7;
    await stateManager.save(state);
    await runWebhooksStep(state, db, config, registry, credentialResolver);
    state.completedSteps.push(7);
    state.currentStep = 8;
    await stateManager.save(state);
    renderProgress(state);
  }

  // ── Step 8: Complete ──
  state.currentStep = 8;
  state.completedSteps.push(8);
  await runCompleteStep(state, stateManager);
}

/**
 * Non-interactive mode: reads all values from env vars, validates, and stores.
 * Kept as-is for backwards compatibility.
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

// --- Helpers: ingestion server management ---

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

function findIngestionRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, "package.json"))) {
      try {
        const raw = readFileSync(join(dir, "package.json"), "utf-8");
        const pkg = JSON.parse(raw);
        if (pkg.name === "@ticket-to-pr/ingestion") return dir;
      } catch {
        // ignore
      }
    }
    if (existsSync(join(dir, "src", "cli", "index.ts"))) return dir;
    dir = join(dir, "..");
  }
  return process.cwd();
}

async function startIngestionServer(
  port: number,
  state: OnboardingState,
): Promise<ChildProcess | null> {
  const ingestionRoot = findIngestionRoot();

  // Build env for the server process
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  if (state.metadata.postgresUri) env.DATABASE_URL = state.metadata.postgresUri;
  if (state.metadata.redisUri) env.TTPR_REDIS_URI = state.metadata.redisUri;
  if (state.metadata.encryptionKey) env.ENCRYPTION_KEY = state.metadata.encryptionKey;
  env.PORT = String(port);

  info(`Starting ingestion server on port ${port}...`);

  try {
    const child = spawn("npx", ["tsx", "src/index.ts"], {
      cwd: ingestionRoot,
      env,
      stdio: "ignore",
      detached: true,
    });

    child.unref();

    // Wait a few seconds for the server to start, then verify
    await new Promise((r) => setTimeout(r, 3000));
    const running = await isPortInUse(port);
    if (running) {
      success(`Ingestion server started (PID: ${child.pid})`);
      return child;
    }

    // Try a bit longer
    await new Promise((r) => setTimeout(r, 3000));
    const runningRetry = await isPortInUse(port);
    if (runningRetry) {
      success(`Ingestion server started (PID: ${child.pid})`);
      return child;
    }

    error("Ingestion server did not start. Continuing without it.");
    info("You can start it manually later: npm run dev");
    return null;
  } catch (err) {
    error(`Could not start ingestion server: ${err instanceof Error ? err.message : String(err)}`);
    info("You can start it manually later: npm run dev");
    return null;
  }
}
