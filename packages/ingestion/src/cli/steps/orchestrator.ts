import { execFile as execFileCb, spawn } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, open as fsOpen } from "node:fs/promises";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { confirm, password, input } from "@inquirer/prompts";
import { heading, success, error, info, spinner, warn } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";

const execFile = promisify(execFileCb);

export async function runOrchestratorStep(state: OnboardingState): Promise<void> {
  heading("Step 5 · Orchestrator");

  const orchDir = findOrchestratorDir();
  if (!orchDir) {
    warn("Could not find orchestrator directory");
    info("Expected at: packages/orchestrator (relative to project root)");
    info("You can start the orchestrator manually later:");
    console.log("    cd packages/orchestrator && python3 -m src.main");
    console.log();
    return;
  }

  // Check Python
  const pythonOk = await checkPython();
  if (!pythonOk) {
    warn("python3 not found in PATH");
    info("Install Python 3.10+ to run the orchestrator");
    return;
  }

  // Prompt for OpenAI API key (required for triage + repo resolver stages)
  await promptOpenAiKey(state);

  // Install Python dependencies if needed
  await installDeps(orchDir);

  // Write orchestrator .env
  await writeOrchestratorEnv(orchDir, state);

  // Ask to start
  const shouldStart = await confirm({
    message: "Start the orchestrator now?",
    default: true,
  });

  if (!shouldStart) {
    info("You can start it later:");
    console.log(`    cd ${orchDir} && python3 -m src.main`);
    console.log();
    return;
  }

  // Spawn detached with log file so user can check output
  const logPath = join(orchDir, "orchestrator.log");
  const spin = spinner("Starting orchestrator...");
  try {
    const logFd = await fsOpen(logPath, "a");
    const logStream = logFd.createWriteStream();

    const child = spawn("python3", ["-m", "src.main"], {
      cwd: orchDir,
      stdio: ["ignore", logStream, logStream],
      detached: true,
      env: { ...process.env },
    });
    child.unref();
    // Close the fd in parent so it doesn't keep the process reference
    logStream.on("close", () => logFd.close().catch(() => {}));

    const pid = child.pid;
    if (pid) {
      state.metadata.orchestratorPid = pid;
    }

    // Wait for Python to start — give it a reasonable window
    await new Promise((r) => setTimeout(r, 5000));

    if (pid && isProcessAlive(pid)) {
      spin.succeed(`Orchestrator started (PID: ${pid})`);
      info(`Logs: ${logPath}`);
    } else {
      spin.warn("Orchestrator started but may have exited");
      info(`Check logs: cat ${logPath}`);
    }
  } catch (err) {
    spin.fail("Failed to start orchestrator");
    error(err instanceof Error ? err.message : String(err));
    info("Start manually: cd packages/orchestrator && python3 -m src.main");
  }
}

async function checkPython(): Promise<boolean> {
  try {
    const { stdout } = await execFile("python3", ["--version"], { timeout: 5000 });
    info(`Python: ${stdout.trim()}`);
    return true;
  } catch {
    return false;
  }
}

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

async function installDeps(orchDir: string): Promise<void> {
  const reqFile = join(orchDir, "requirements.txt");
  if (!existsSync(reqFile)) return;

  const spin = spinner("Installing orchestrator dependencies...");
  try {
    await execFile("pip3", ["install", "-q", "-r", "requirements.txt"], {
      cwd: orchDir,
      timeout: 120_000,
    });
    spin.succeed("Dependencies installed");
  } catch {
    spin.warn("Could not install dependencies automatically");
    info("Run manually: cd packages/orchestrator && pip install -r requirements.txt");
  }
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
  // Try common locations relative to cwd
  const candidates = [
    join(process.cwd(), "..", "orchestrator"),
    join(process.cwd(), "..", "..", "packages", "orchestrator"),
    join(process.cwd(), "packages", "orchestrator"),
  ];

  for (const dir of candidates) {
    const resolved = resolve(dir);
    if (existsSync(join(resolved, "src", "main.py"))) {
      return resolved;
    }
  }

  return null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
