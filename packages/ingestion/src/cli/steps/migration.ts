import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { heading, success, error, info, spinner } from "../ui.js";
import { askEncryptionKey } from "../prompts.js";
import type { OnboardingState } from "../onboarding-state.js";

const execFile = promisify(execFileCb);

export async function runMigrationStep(state: OnboardingState): Promise<void> {
  heading("Step 2 · Database & Encryption");

  // 1. Encryption key
  const existingKey = process.env.ENCRYPTION_KEY;
  const key = await askEncryptionKey(existingKey);
  state.metadata.encryptionKey = key;
  process.env.ENCRYPTION_KEY = key;

  // 2. Set DATABASE_URL in env for drizzle-kit
  if (state.metadata.postgresUri) {
    process.env.DATABASE_URL = state.metadata.postgresUri;
  }

  // 3. Run the same versioned migration bootstrap the service uses at startup
  const spin = spinner("Running database migrations...");
  try {
    const ingestionRoot = findIngestionRoot();
    await execFile("npm", ["run", "db:migrate"], {
      cwd: ingestionRoot,
      timeout: 30_000,
      env: {
        ...process.env,
        DATABASE_URL: state.metadata.postgresUri || process.env.DATABASE_URL,
      },
    });
    spin.succeed("Database schema up to date");
  } catch (err) {
    spin.fail("Migration failed");
    error(err instanceof Error ? err.message : String(err));
    info("You can run migrations manually later: npm run db:migrate");
  }

  // 4. Write .env file for persistence
  await writeEnvFile(state);

  success("Database and encryption configured");
}

async function writeEnvFile(state: OnboardingState): Promise<void> {
  const envPath = join(findIngestionRoot(), ".env");
  const lines: string[] = [];

  // Read existing .env to preserve other vars
  let existing = "";
  try {
    existing = await readFile(envPath, "utf-8");
  } catch {
    // No existing .env
  }

  // Parse existing into a map
  const envMap = new Map<string, string>();
  for (const line of existing.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      envMap.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
    }
  }

  // Set/override our keys
  if (state.metadata.postgresUri) {
    envMap.set("DATABASE_URL", state.metadata.postgresUri);
  }
  if (state.metadata.redisUri) {
    envMap.set("TTPR_REDIS_URI", state.metadata.redisUri);
  }
  if (state.metadata.encryptionKey) {
    envMap.set("ENCRYPTION_KEY", state.metadata.encryptionKey);
  }

  for (const [k, v] of envMap) {
    lines.push(`${k}=${v}`);
  }

  await writeFile(envPath, lines.join("\n") + "\n");
  info(`Configuration saved to .env`);
}

function findIngestionRoot(): string {
  // Walk up from cwd to find package.json with @ticket-to-pr/ingestion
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
    // Check if we're in the src/cli directory of ingestion
    if (existsSync(join(dir, "src", "cli", "index.ts"))) return dir;
    dir = join(dir, "..");
  }
  return process.cwd();
}
