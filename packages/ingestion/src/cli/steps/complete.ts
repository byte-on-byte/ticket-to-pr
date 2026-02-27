import { confirm } from "@inquirer/prompts";
import chalk from "chalk";
import { heading, success, info } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";
import type { OnboardingStateManager } from "../onboarding-state.js";

export async function runCompleteStep(
  state: OnboardingState,
  stateManager: OnboardingStateManager,
): Promise<void> {
  heading("Setup Complete");

  // Print summary
  console.log(chalk.bold("─── Summary ──────────────────────────────────────"));
  console.log();

  const meta = state.metadata;

  const rows: [string, string | undefined][] = [
    ["PostgreSQL", meta.postgresUri ? maskUri(meta.postgresUri) : undefined],
    ["Redis", meta.redisUri ? maskUri(meta.redisUri) : undefined],
    ["Base URL", meta.baseUrl],
    ["Tenant", meta.tenantId],
    ["GitHub App", meta.githubAppId ? `ID: ${meta.githubAppId}` : undefined],
    ["GitHub Org", meta.githubOrg],
    ["Orchestrator", meta.orchestratorPid ? `PID: ${meta.orchestratorPid}` : "not started"],
    ["Coding Agent", meta.codingAgent],
    ["Webhooks", meta.webhookSources?.join(", ") || "none"],
  ];

  for (const [label, value] of rows) {
    const icon = value && value !== "not started" && value !== "none"
      ? chalk.green("✔")
      : chalk.gray("○");
    const displayValue = value || chalk.gray("not configured");
    console.log(`  ${icon} ${label.padEnd(16)} ${displayValue}`);
  }

  console.log();

  if (meta.baseUrl) {
    console.log(`  Admin dashboard:  ${chalk.cyan(`${meta.baseUrl}/admin/`)}`);
    console.log(`  Jobs dashboard:   ${chalk.cyan(`${meta.baseUrl}/admin/jobs/`)}`);
    console.log();
  }

  // Clear onboarding state
  await stateManager.clear();

  // Offer to start the service
  console.log(`  Start the service:  ${chalk.cyan("npm run dev")}`);
  console.log(`  Send a test ticket: ${chalk.cyan("./scripts/send-test-ticket.sh bug")}`);
  console.log();

  success("Setup complete! You're ready to go.");
}

function maskUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return uri.slice(0, 30) + "...";
  }
}
