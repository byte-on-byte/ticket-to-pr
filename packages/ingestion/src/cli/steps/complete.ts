import { execFile as execFileCb } from "node:child_process";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import chalk from "chalk";
import { heading, success, error, info, spinner } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";
import type { OnboardingStateManager } from "../onboarding-state.js";
import { findProjectRoot } from "./orchestrator.js";

const execFile = promisify(execFileCb);

export async function runCompleteStep(
  state: OnboardingState,
  stateManager: OnboardingStateManager,
): Promise<void> {
  heading("Step 5 · Start Services");

  const baseUrl = state.metadata.baseUrl ?? `http://localhost:3007`;
  const adminUrl = `${baseUrl}/admin/`;
  const projectRoot = findProjectRoot();

  /** Env with Docker credential helper in PATH (macOS Docker Desktop). */
  const dockerEnv = {
    ...process.env,
    PATH: `/Applications/Docker.app/Contents/Resources/bin:${process.env.PATH}`,
  };

  // Start both services via Docker
  const spin = spinner("Starting ingestion + orchestrator in Docker...");
  try {
    await execFile(
      "docker",
      ["compose", "up", "-d", "--build", "ingestion", "orchestrator"],
      { cwd: projectRoot, timeout: 180_000, env: dockerEnv },
    );

    // Wait for the ingestion port to become reachable
    const port = parseInt(baseUrl.replace(/.*:(\d+).*/, "$1"), 10) || 3007;
    let reachable = false;
    for (let i = 0; i < 15; i++) {
      reachable = await isPortInUse(port);
      if (reachable) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (reachable) {
      spin.succeed("Services running in Docker");
    } else {
      spin.warn("Containers started but ingestion port not reachable yet");
      info("Check logs: docker compose logs ingestion orchestrator");
    }
  } catch (err) {
    spin.fail("Failed to start services via Docker");
    error(err instanceof Error ? err.message : String(err));
    info("Start manually: docker compose up -d ingestion orchestrator");
  }

  // Clear onboarding state
  await stateManager.clear();

  // Print admin URL + remaining steps
  console.log();
  console.log(chalk.bold("─── What's Next ──────────────────────────────────"));
  console.log();
  console.log(`  Open the admin dashboard to finish setup:`);
  console.log();
  console.log(`    ${chalk.cyan(adminUrl)}`);
  console.log();
  console.log(`  Remaining steps (in the admin UI):`);
  console.log(`    ${chalk.gray("1.")} Connect a GitHub App`);
  console.log(`    ${chalk.gray("2.")} Configure a coding agent (Codex, Claude Code, or OpenCode)`);
  console.log(`    ${chalk.gray("3.")} Connect a ticket source (Zendesk, Google Chat, or Slack)`);
  console.log();

  success("Setup complete! Open the admin dashboard to continue.");
}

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
