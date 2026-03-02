import chalk from "chalk";
import ora, { type Ora } from "ora";
import type { IntegrationId, ConnectionStatus } from "../integrations/types.js";
import type { OnboardingState } from "./onboarding-state.js";

const STEP_LABELS = [
  "Infrastructure",
  "Database",
  "Base URL",
  "OpenAI Key",
  "Complete",
];

export function banner(): void {
  console.log();
  console.log(chalk.bold.cyan("  ttpr Setup Wizard"));
  console.log();
}

export function renderProgress(state: OnboardingState): void {
  const current = state.currentStep;
  const completed = new Set(state.completedSteps);

  console.log();
  const parts = STEP_LABELS.map((label, i) => {
    const stepNum = i + 1;
    if (completed.has(stepNum)) {
      return chalk.green(`✔ ${stepNum}`);
    }
    if (stepNum === current) {
      return chalk.cyan.bold(`● ${stepNum}`);
    }
    return chalk.gray(`○ ${stepNum}`);
  });
  console.log(`  ${parts.join("  ")}`);

  // Label line
  const labelParts = STEP_LABELS.map((label, i) => {
    const stepNum = i + 1;
    const short = label.length > 10 ? label.slice(0, 9) + "…" : label;
    if (completed.has(stepNum)) return chalk.green(short.padEnd(6));
    if (stepNum === current) return chalk.cyan.bold(short.padEnd(6));
    return chalk.gray(short.padEnd(6));
  });
  console.log(`  ${labelParts.join("")}`);
  console.log();
}

export function success(msg: string): void {
  console.log(chalk.green(`  ✔ ${msg}`));
}

export function error(msg: string): void {
  console.log(chalk.red(`  ✘ ${msg}`));
}

export function info(msg: string): void {
  console.log(chalk.gray(`  ℹ ${msg}`));
}

export function warn(msg: string): void {
  console.log(chalk.yellow(`  ⚠ ${msg}`));
}

export function heading(title: string): void {
  console.log();
  console.log(chalk.bold(`─── ${title} ${"─".repeat(Math.max(0, 40 - title.length))}`));
  console.log();
}

export function spinner(msg: string): Ora {
  return ora({ text: msg, indent: 2 }).start();
}

export interface IntegrationSummaryItem {
  id: IntegrationId;
  name: string;
  status: ConnectionStatus;
  detail?: string;
}

export function summary(integrations: IntegrationSummaryItem[], baseUrl?: string): void {
  console.log();
  console.log(chalk.bold("─── Summary ──────────────────────────────────────"));
  console.log();

  for (const item of integrations) {
    const icon = item.status === "connected"
      ? chalk.green("✔")
      : item.status === "configured"
        ? chalk.yellow("✔")
        : item.status === "disconnected"
          ? chalk.hex("#f59e0b")("⏸")
          : item.status === "error"
            ? chalk.red("✘")
            : chalk.gray("○");

    const statusLabel = item.status === "connected"
      ? chalk.green("Connected")
      : item.status === "configured"
        ? chalk.yellow("Configured")
        : item.status === "disconnected"
          ? chalk.hex("#f59e0b")("Disconnected")
          : item.status === "error"
            ? chalk.red("Error")
            : chalk.gray("Skipped");

    const detail = item.detail ? chalk.gray(` (${item.detail})`) : "";
    console.log(`  ${item.name.padEnd(14)} ${icon} ${statusLabel}${detail}`);
  }

  if (baseUrl) {
    console.log();
    console.log(`  Webhook URL:      ${chalk.cyan(`${baseUrl}/webhooks/zendesk`)}`);
    console.log(`  Admin dashboard:  ${chalk.cyan(`${baseUrl}/admin/`)}`);
  }

  console.log();
  console.log(`  Run ${chalk.cyan("npm run dev")} to start the service.`);
  console.log();
}
