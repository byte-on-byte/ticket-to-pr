import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { select, input } from "@inquirer/prompts";
import pg from "pg";
import Redis from "ioredis";
import { heading, success, error, info, spinner, warn } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";

const execFile = promisify(execFileCb);

/** Env with Docker credential helper in PATH (macOS Docker Desktop). */
const dockerEnv = {
  ...process.env,
  PATH: `/Applications/Docker.app/Contents/Resources/bin:${process.env.PATH}`,
};

export async function runInfrastructureStep(state: OnboardingState): Promise<void> {
  heading("Step 1 · Infrastructure");

  // --- PostgreSQL ---
  const pgUri = await resolvePostgres(state);
  state.metadata.postgresUri = pgUri;

  // --- Redis ---
  const redisUri = await resolveRedis(state);
  state.metadata.redisUri = redisUri;

  success("Infrastructure ready");
}

async function resolvePostgres(state: OnboardingState): Promise<string> {
  // Check env vars first
  const envUri = process.env.TTPR_POSTGRES_URI || process.env.DATABASE_URL;
  if (envUri) {
    info(`PostgreSQL URI found in environment: ${maskUri(envUri)}`);
    const valid = await testPostgres(envUri);
    if (valid) {
      success("PostgreSQL connected");
      return envUri;
    }
    warn(`Could not connect to ${maskUri(envUri)} — is the database running?`);
  }

  const method = await select<"docker" | "existing">({
    message: "PostgreSQL setup:",
    choices: [
      { name: "Run in Docker (recommended)", value: "docker" },
      { name: "Use an existing PostgreSQL instance", value: "existing" },
    ],
  });

  if (method === "docker") {
    return startPostgresDocker();
  }

  return promptPostgresUri();
}

async function resolveRedis(state: OnboardingState): Promise<string> {
  const envUri = process.env.TTPR_REDIS_URI;
  const envHost = process.env.REDIS_HOST;
  if (envUri) {
    info(`Redis URI found in environment: ${envUri}`);
    const valid = await testRedis(envUri);
    if (valid) {
      success("Redis connected");
      return envUri;
    }
    warn(`Could not connect to ${envUri} — is Redis running?`);
  } else if (envHost && envHost !== "localhost") {
    const port = process.env.REDIS_PORT || "6379";
    const pwd = process.env.REDIS_PASSWORD;
    const builtUri = pwd
      ? `redis://:${pwd}@${envHost}:${port}`
      : `redis://${envHost}:${port}`;
    const valid = await testRedis(builtUri);
    if (valid) {
      success("Redis connected");
      return builtUri;
    }
  }

  const method = await select<"docker" | "existing">({
    message: "Redis setup:",
    choices: [
      { name: "Run in Docker (recommended)", value: "docker" },
      { name: "Use an existing Redis instance", value: "existing" },
    ],
  });

  if (method === "docker") {
    return startRedisDocker();
  }

  return promptRedisUri();
}

async function startPostgresDocker(): Promise<string> {
  const spin = spinner("Starting PostgreSQL in Docker...");
  try {
    const projectRoot = findProjectRoot();
    await execFile("docker", ["compose", "up", "-d", "postgres"], {
      cwd: projectRoot,
      timeout: 60_000,
      env: dockerEnv,
    });

    // Wait for healthcheck
    await waitForHealthy("postgres", projectRoot);
    const uri = "postgresql://ticketpr:ticketpr@localhost:5432/ticketpr";
    spin.succeed("PostgreSQL running in Docker");
    return uri;
  } catch (err) {
    spin.fail("Failed to start PostgreSQL in Docker");
    error(err instanceof Error ? err.message : String(err));
    info("Falling back to manual URI entry");
    return promptPostgresUri();
  }
}

async function startRedisDocker(): Promise<string> {
  const spin = spinner("Starting Redis in Docker...");
  try {
    const projectRoot = findProjectRoot();
    await execFile("docker", ["compose", "up", "-d", "redis"], {
      cwd: projectRoot,
      timeout: 60_000,
      env: dockerEnv,
    });

    await waitForHealthy("redis", projectRoot);
    const uri = "redis://localhost:6379";
    spin.succeed("Redis running in Docker");
    return uri;
  } catch (err) {
    spin.fail("Failed to start Redis in Docker");
    error(err instanceof Error ? err.message : String(err));
    info("Falling back to manual URI entry");
    return promptRedisUri();
  }
}

async function waitForHealthy(service: string, cwd: string, maxRetries = 15): Promise<void> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const { stdout } = await execFile(
        "docker",
        ["compose", "ps", service, "--format", "{{.Health}}"],
        { cwd, timeout: 5000 },
      );
      if (stdout.trim().toLowerCase() === "healthy") return;
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${service} did not become healthy in time`);
}

async function promptPostgresUri(): Promise<string> {
  while (true) {
    const uri = await input({
      message: "PostgreSQL connection string:",
      default: "postgresql://localhost:5432/ticket_to_pr",
      validate: (val) => {
        if (!val.startsWith("postgresql://") && !val.startsWith("postgres://")) {
          return "Must be a valid PostgreSQL connection string";
        }
        return true;
      },
    });

    const valid = await testPostgres(uri);
    if (valid) {
      success("PostgreSQL connected");
      return uri;
    }
    warn("Could not connect. Please check the URI and try again.");
  }
}

async function promptRedisUri(): Promise<string> {
  while (true) {
    const uri = await input({
      message: "Redis URI:",
      default: "redis://localhost:6379",
      validate: (val) => {
        if (!val.startsWith("redis://") && !val.startsWith("rediss://")) {
          return "Must be a valid Redis URI (redis:// or rediss://)";
        }
        return true;
      },
    });

    const valid = await testRedis(uri);
    if (valid) {
      success("Redis connected");
      return uri;
    }
    warn("Could not connect. Please check the URI and try again.");
  }
}

async function testPostgres(uri: string): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: uri, connectionTimeoutMillis: 5000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

async function testRedis(uri: string): Promise<boolean> {
  const redis = new Redis(uri, {
    connectTimeout: 5000,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null, // Don't retry on connection failure
  });
  // Suppress noisy unhandled error events from ioredis
  redis.on("error", () => {});
  try {
    await redis.connect();
    await redis.ping();
    return true;
  } catch {
    return false;
  } finally {
    redis.disconnect();
  }
}

/** Show host/port but mask credentials: postgresql://user:***@localhost:5432/db */
function maskUri(uri: string): string {
  try {
    const u = new URL(uri);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return uri;
  }
}

function findProjectRoot(): string {
  // Walk up from cwd to find docker-compose.yml
  let dir = process.cwd();
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, "docker-compose.yml"))) return dir;
    dir = join(dir, "..");
  }
  // Default: assume CWD is within the monorepo
  return join(process.cwd(), "..", "..");
}
