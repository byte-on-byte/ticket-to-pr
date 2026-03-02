import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { confirm, password } from "@inquirer/prompts";
import { heading, success, error, info, spinner, warn } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";

const execFile = promisify(execFileCb);

export async function runOrchestratorStep(state: OnboardingState): Promise<void> {
  heading("Step 5 · Orchestrator");

  // Prompt for OpenAI API key (required for triage + repo resolver stages)
  await promptOpenAiKey(state);

  // Write orchestrator .env (container reads it via env_file)
  const orchDir = findOrchestratorDir();
  if (orchDir) {
    await writeOrchestratorEnv(orchDir, state);
  } else {
    warn("Could not find orchestrator directory to write .env");
    info("Expected at: packages/orchestrator (relative to project root)");
  }

  // Ask to start
  const shouldStart = await confirm({
    message: "Start the orchestrator now?",
    default: true,
  });

  if (!shouldStart) {
    info("You can start it later:");
    console.log("    docker compose up -d orchestrator");
    console.log();
    return;
  }

  const projectRoot = findProjectRoot();
  const spin = spinner("Starting orchestrator in Docker...");

  /** Env with Docker credential helper in PATH (macOS Docker Desktop). */
  const dockerEnv = {
    ...process.env,
    PATH: `/Applications/Docker.app/Contents/Resources/bin:${process.env.PATH}`,
  };

  try {
    await execFile("docker", ["compose", "up", "-d", "--build", "orchestrator"], {
      cwd: projectRoot,
      timeout: 120_000,
      env: dockerEnv,
    });

    // Verify the container is running
    const { stdout } = await execFile(
      "docker",
      ["compose", "ps", "orchestrator", "--format", "{{.State}}"],
      { cwd: projectRoot, timeout: 5000, env: dockerEnv },
    );

    if (stdout.trim().toLowerCase() === "running") {
      spin.succeed("Orchestrator running in Docker");
      info("Logs: docker compose logs orchestrator");
    } else {
      spin.warn("Orchestrator container started but state is: " + stdout.trim());
      info("Check logs: docker compose logs orchestrator");
    }
  } catch (err) {
    spin.fail("Failed to start orchestrator container");
    error(err instanceof Error ? err.message : String(err));
    info("Start manually: docker compose up -d orchestrator");
  }
}

/**
 * Standalone step: prompt for OpenAI API key and write orchestrator .env.
 * Used by the simplified 5-step setup flow.
 *
 * If credentialResolver and tenantId are provided, the key is also persisted
 * in the integration_configs DB table so the orchestrator can read it via
 * CredentialReader without needing an OPENAI_API_KEY env var.
 */
export async function runOpenAiKeyStep(
  state: OnboardingState,
  credentialResolver?: CredentialResolver,
  tenantId?: string,
): Promise<void> {
  heading("Step 4 · OpenAI API Key");

  await promptOpenAiKey(state);

  // Store in DB so the orchestrator can read via CredentialReader
  if (credentialResolver && tenantId && state.metadata.openaiApiKey) {
    try {
      await credentialResolver.store("openai", tenantId, {
        apiKey: state.metadata.openaiApiKey,
      });
      info("OpenAI API key stored in database");
    } catch (err) {
      warn(`Could not store OpenAI key in database: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Write orchestrator .env so the container picks it up
  const orchDir = findOrchestratorDir();
  if (orchDir) {
    await writeOrchestratorEnv(orchDir, state);
  } else {
    warn("Could not find orchestrator directory to write .env");
    info("Expected at: packages/orchestrator (relative to project root)");
  }
}

export { findProjectRoot, findOrchestratorDir, writeOrchestratorEnv };

async function promptOpenAiKey(state: OnboardingState): Promise<void> {
  // Check if already set in environment or state
  const existing = process.env.OPENAI_API_KEY || state.metadata.openaiApiKey;
  if (existing) {
    info("OpenAI API key found");
    state.metadata.openaiApiKey = existing;
    return;
  }

  console.log();
  info("The orchestrator uses OpenAI for ticket triage and repo resolution.");
  info("Get a key at: https://platform.openai.com/api-keys");
  console.log();

  const apiKey = await password({
    message: "OpenAI API key (sk-...):",
    validate: (val) => {
      if (!val) return "API key is required for the orchestrator to function";
      if (!val.startsWith("sk-")) return "Key should start with sk-";
      return true;
    },
  });

  state.metadata.openaiApiKey = apiKey;
  process.env.OPENAI_API_KEY = apiKey;
}

async function writeOrchestratorEnv(orchDir: string, state: OnboardingState): Promise<void> {
  const envPath = join(orchDir, ".env");
  const lines: string[] = [];

  // Convert postgres URI to asyncpg format
  if (state.metadata.postgresUri) {
    let asyncpgUri = state.metadata.postgresUri;
    if (asyncpgUri.startsWith("postgresql://")) {
      asyncpgUri = asyncpgUri.replace("postgresql://", "postgresql+asyncpg://");
    } else if (asyncpgUri.startsWith("postgres://")) {
      asyncpgUri = asyncpgUri.replace("postgres://", "postgresql+asyncpg://");
    }
    lines.push(`DATABASE_URL=${asyncpgUri}`);
  }

  // Redis
  if (state.metadata.redisUri) {
    lines.push(`REDIS_URL=${state.metadata.redisUri}`);
  }

  // Encryption key
  if (state.metadata.encryptionKey) {
    lines.push(`ENCRYPTION_KEY=${state.metadata.encryptionKey}`);
  }

  // OpenAI API key
  if (state.metadata.openaiApiKey) {
    lines.push(`OPENAI_API_KEY=${state.metadata.openaiApiKey}`);
  }

  try {
    await writeFile(envPath, lines.join("\n") + "\n");
    info("Orchestrator .env written");
  } catch (err) {
    warn(`Could not write ${envPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function findOrchestratorDir(): string | null {
  const candidates = [
    join(process.cwd(), "..", "orchestrator"),
    join(process.cwd(), "..", "..", "packages", "orchestrator"),
    join(process.cwd(), "packages", "orchestrator"),
  ];

  for (const dir of candidates) {
    if (existsSync(join(dir, "src", "main.py")) || existsSync(join(dir, "requirements.txt"))) {
      return dir;
    }
  }

  return null;
}

function findProjectRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, "docker-compose.yml"))) return dir;
    dir = join(dir, "..");
  }
  return join(process.cwd(), "..", "..");
}
