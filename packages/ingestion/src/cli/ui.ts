import chalk from "chalk";
import ora, { type Ora } from "ora";
import type { IntegrationId, ConnectionStatus } from "../integrations/types.js";

export function banner(): void {
  console.log();
  console.log(chalk.bold.cyan("  ticket-to-pr Setup Wizard"));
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
        : item.status === "error"
          ? chalk.red("✘")
          : chalk.gray("○");

    const statusLabel = item.status === "connected"
      ? chalk.green("Connected")
      : item.status === "configured"
        ? chalk.yellow("Configured")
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
