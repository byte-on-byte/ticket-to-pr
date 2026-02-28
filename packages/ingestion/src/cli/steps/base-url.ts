import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { input, select, confirm } from "@inquirer/prompts";
import { heading, success, info, warn, spinner } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";

const execFile = promisify(execFileCb);

export async function runBaseUrlStep(state: OnboardingState): Promise<void> {
  heading("Step 3 · Service Base URL");

  const port = process.env.PORT || "3000";

  const url = await input({
    message: "Service base URL:",
    default: `http://localhost:${port}`,
  });

  const parsed = safeParseUrl(url);

  if (parsed && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
    warn("localhost URLs won't receive external webhooks (Zendesk, GitHub, etc.)");
    console.log();

    const useNgrok = await confirm({
      message: "Start ngrok for a public tunnel?",
      default: true,
    });

    if (useNgrok) {
      const publicUrl = await startNgrok(parseInt(parsed.port || port, 10));
      if (publicUrl) {
        state.metadata.baseUrl = publicUrl;
        await persistBaseUrl(publicUrl);
        success(`Public URL: ${publicUrl}`);
        return;
      }
      info("Continuing with localhost URL");
    }
  }

  state.metadata.baseUrl = url;
  await persistBaseUrl(url);
  success(`Base URL set to ${url}`);
}

async function startNgrok(port: number): Promise<string | null> {
  // Check if ngrok is available
  try {
    await execFile("ngrok", ["version"], { timeout: 5000 });
  } catch {
    warn("ngrok not found in PATH. Install from https://ngrok.com/download");
    return null;
  }

  const spin = spinner(`Starting ngrok tunnel to port ${port}...`);
  try {
    // Spawn ngrok in background
    const { spawn } = await import("node:child_process");
    const child = spawn("ngrok", ["http", String(port)], {
      stdio: "ignore",
      detached: true,
    });
    child.unref();

    // Poll the local API for the tunnel URL
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetch("http://localhost:4040/api/tunnels");
        if (res.ok) {
          const data = await res.json() as { tunnels: Array<{ public_url: string; proto: string }> };
          const tunnel = data.tunnels.find((t) => t.proto === "https") ?? data.tunnels[0];
          if (tunnel?.public_url) {
            spin.succeed(`ngrok tunnel: ${tunnel.public_url}`);
            return tunnel.public_url;
          }
        }
      } catch {
        // Still starting up
      }
    }

    spin.fail("Timed out waiting for ngrok tunnel");
    return null;
  } catch (err) {
    spin.fail("Failed to start ngrok");
    return null;
  }
}

async function persistBaseUrl(baseUrl: string): Promise<void> {
  const envPath = join(findIngestionRoot(), ".env");
  let existing = "";
  try {
    existing = await readFile(envPath, "utf-8");
  } catch {
    // No existing .env
  }

  const envMap = new Map<string, string>();
  for (const line of existing.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      envMap.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
    }
  }

  envMap.set("SERVICE_BASE_URL", baseUrl);

  const lines: string[] = [];
  for (const [k, v] of envMap) {
    lines.push(`${k}=${v}`);
  }
  await writeFile(envPath, lines.join("\n") + "\n");
  process.env.SERVICE_BASE_URL = baseUrl;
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

function safeParseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}
