#!/usr/bin/env node

// Suppress pino logging in CLI mode.
// Must run before any module that imports the logger is evaluated,
// so we set it before dynamic imports and use only dynamic imports below.
import "dotenv/config";
process.env.LOG_LEVEL = "fatal";

const COMMANDS = ["setup", "status", "health"] as const;
type Command = (typeof COMMANDS)[number];

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] as Command | undefined;
  const flags = new Set(args.slice(1));
  const nonInteractive = flags.has("--non-interactive");

  if (!command || !COMMANDS.includes(command)) {
    printUsage();
    process.exit(command ? 1 : 0);
  }

  // Dynamic imports — all modules that transitively import pino logger
  const { loadConfig } = await import("../config.js");
  const { getDb, closeDb } = await import("../db/connection.js");
  const { IntegrationRegistry } = await import("../integrations/registry.js");
  const { CredentialResolver } = await import("../services/credential-resolver.js");
  const { GitHubProvider } = await import("../integrations/github/provider.js");
  const { ZendeskProvider } = await import("../integrations/zendesk/provider.js");
  const { GChatProvider } = await import("../integrations/gchat/provider.js");
  const { SlackProvider } = await import("../integrations/slack/provider.js");
  const { CodexProvider } = await import("../integrations/codex/provider.js");
  const { ClaudeCodeProvider } = await import("../integrations/claude-code/provider.js");
  const { OpenCodeProvider } = await import("../integrations/opencode/provider.js");
  const { runSetup } = await import("./setup.js");
  const { banner, error, info, heading, spinner, summary } = await import("./ui.js");

  type CliIntegrationId = "github" | "zendesk" | "gchat" | "slack" | "codex" | "claude_code" | "opencode";
  interface IntegrationSummaryItem {
    id: CliIntegrationId;
    name: string;
    status: "not_configured" | "configured" | "connected" | "error";
    detail?: string;
  }

  // For the setup command, DATABASE_URL may not exist yet —
  // the setup flow handles bootstrapping infrastructure.
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (err) {
    if (command === "setup" && !nonInteractive) {
      // Allow setup to proceed without DATABASE_URL — step 1 will set it up
      // DATABASE_URL is now optional in the schema, so this should succeed
      config = loadConfig();
    } else {
      error("Failed to load configuration.");
      if (err instanceof Error && err.message.includes("DATABASE_URL")) {
        info("Set DATABASE_URL in your .env file or environment.");
        info("Example: DATABASE_URL=postgresql://localhost:5432/ticket_to_pr");
      } else {
        info(err instanceof Error ? err.message : String(err));
      }
      process.exit(1);
    }
  }

  // For non-setup commands, we need DATABASE_URL
  if (command !== "setup" && !config.DATABASE_URL) {
    error("DATABASE_URL is required. Set it in your .env file or run: ttpr setup");
    process.exit(1);
  }

  // For setup in interactive mode, skip upfront checks — the flow handles everything
  if (command === "setup" && !nonInteractive) {
    // Initialize registry (doesn't need DB)
    const registry = new IntegrationRegistry();

    // We might not have a DB yet — that's OK for interactive setup
    let db = null;
    let credentialResolver: InstanceType<typeof CredentialResolver> | null = null;

    if (config.DATABASE_URL) {
      db = getDb(config.DATABASE_URL);
      credentialResolver = new CredentialResolver(db, config);
    }

    // Register providers (they'll be used once DB is available)
    const registerProviders = (
      cfg: typeof config,
      database: any,
      cr: InstanceType<typeof CredentialResolver>,
    ) => {
      const githubProvider = new GitHubProvider(cfg, database);
      githubProvider.setCredentialResolver(cr);
      registry.register(githubProvider);

      const zendeskProvider = new ZendeskProvider(cfg, database);
      zendeskProvider.setCredentialResolver(cr);
      registry.register(zendeskProvider);

      const gchatProvider = new GChatProvider(cfg, database);
      gchatProvider.setCredentialResolver(cr);
      registry.register(gchatProvider);

      const slackProvider = new SlackProvider(cfg, database);
      slackProvider.setCredentialResolver(cr);
      registry.register(slackProvider);

      const codexProvider = new CodexProvider(cfg, database);
      codexProvider.setCredentialResolver(cr);
      registry.register(codexProvider);

      const claudeCodeProvider = new ClaudeCodeProvider(cfg, database);
      claudeCodeProvider.setCredentialResolver(cr);
      registry.register(claudeCodeProvider);

      const openCodeProvider = new OpenCodeProvider(cfg, database);
      openCodeProvider.setCredentialResolver(cr);
      registry.register(openCodeProvider);
    };

    if (db && credentialResolver) {
      registerProviders(config, db, credentialResolver);
    }

    try {
      await runSetup(db, config, registry, credentialResolver!, {
        nonInteractive: false,
        getDb: (uri: string) => {
          const newDb = getDb(uri);
          // Re-register providers with the new DB
          const cr = new CredentialResolver(newDb, loadConfig());
          registerProviders(loadConfig(), newDb, cr);
          return newDb;
        },
        reloadConfig: () => loadConfig(),
      });
    } catch (err) {
      if ((err as { name?: string })?.name === "ExitPromptError") {
        console.log();
        info("Setup cancelled.");
        process.exit(0);
      }
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    } finally {
      await closeDb();
    }
    return;
  }

  // Check encryption key for setup command (non-interactive)
  if (command === "setup" && !nonInteractive && !config.ENCRYPTION_KEY) {
    const { askEncryptionKey } = await import("./prompts.js");
    const key = await askEncryptionKey();
    process.env.ENCRYPTION_KEY = key;
    config = loadConfig();
  }

  if (!config.ENCRYPTION_KEY && command !== "setup") {
    error("ENCRYPTION_KEY is required. Set it in .env or provide it during setup.");
    process.exit(1);
  }

  // Initialize DB and registry
  const db = getDb(config.DATABASE_URL!);
  const credentialResolver = new CredentialResolver(db, config);
  const registry = new IntegrationRegistry();

  // Register providers
  const githubProvider = new GitHubProvider(config, db);
  githubProvider.setCredentialResolver(credentialResolver);
  registry.register(githubProvider);

  const zendeskProvider = new ZendeskProvider(config, db);
  zendeskProvider.setCredentialResolver(credentialResolver);
  registry.register(zendeskProvider);

  const gchatProvider = new GChatProvider(config, db);
  gchatProvider.setCredentialResolver(credentialResolver);
  registry.register(gchatProvider);

  const slackProvider = new SlackProvider(config, db);
  slackProvider.setCredentialResolver(credentialResolver);
  registry.register(slackProvider);

  const codexProvider = new CodexProvider(config, db);
  codexProvider.setCredentialResolver(credentialResolver);
  registry.register(codexProvider);

  const claudeCodeProvider = new ClaudeCodeProvider(config, db);
  claudeCodeProvider.setCredentialResolver(credentialResolver);
  registry.register(claudeCodeProvider);

  const openCodeProvider = new OpenCodeProvider(config, db);
  openCodeProvider.setCredentialResolver(credentialResolver);
  registry.register(openCodeProvider);

  try {
    switch (command) {
      case "setup":
        await runSetup(db, config, registry, credentialResolver, { nonInteractive });
        break;
      case "status":
        await runStatus();
        break;
      case "health":
        await runHealth();
        break;
    }
  } catch (err) {
    // Handle Ctrl+C gracefully
    if ((err as { name?: string })?.name === "ExitPromptError") {
      console.log();
      info("Setup cancelled.");
      process.exit(0);
    }
    error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  } finally {
    await closeDb();
  }

  async function runStatus(): Promise<void> {
    banner();

    const tenantId = process.env.ZENDESK_TENANT_ID ?? process.env.GCHAT_TENANT_ID ?? process.env.SLACK_TENANT_ID ?? "default";
    const statuses = await registry.getAllStatuses(tenantId, credentialResolver);

    const items: IntegrationSummaryItem[] = statuses.map((s) => ({
      id: s.id,
      name: s.manifest.name,
      status: s.status,
      detail: s.lastHealthCheck?.message,
    }));

    summary(items);
  }

  async function runHealth(): Promise<void> {
    banner();
    heading("Health Checks");

    const tenantId = process.env.ZENDESK_TENANT_ID ?? process.env.GCHAT_TENANT_ID ?? process.env.SLACK_TENANT_ID ?? "default";
    const integrationIds: CliIntegrationId[] = ["github", "zendesk", "gchat", "slack", "codex", "claude_code", "opencode"];
    const items: IntegrationSummaryItem[] = [];

    for (const id of integrationIds) {
      const provider = registry.get(id);
      if (!provider) continue;

      const hasCreds = await credentialResolver.hasCredentials(id, tenantId);
      if (!hasCreds) {
        items.push({
          id,
          name: provider.manifest.name,
          status: "not_configured",
        });
        continue;
      }

      const spin = spinner(`Checking ${provider.manifest.name}...`);
      const result = await registry.runHealthCheck(id, tenantId);

      if (result.healthy) {
        spin.succeed(`${provider.manifest.name}: ${result.message}`);
        items.push({
          id,
          name: provider.manifest.name,
          status: "connected",
          detail: result.message,
        });
      } else {
        spin.fail(`${provider.manifest.name}: ${result.message}`);
        items.push({
          id,
          name: provider.manifest.name,
          status: "error",
          detail: result.message,
        });
      }
    }

    summary(items);
  }
}

function printUsage(): void {
  console.log(`
  ${"\x1b[1m"}ttpr${"\x1b[0m"} — ticket-to-pr CLI

  Usage:
    npx ttpr <command> [options]

  Commands:
    setup     Guided setup wizard (8-step onboarding)
    status    Show connection status for all integrations
    health    Run health checks and report results

  Options:
    --non-interactive   Read values from env vars (no prompts)

  Examples:
    npx ttpr setup
    npx ttpr setup --non-interactive
    npx ttpr status
    npx ttpr health
`);
}

main();
