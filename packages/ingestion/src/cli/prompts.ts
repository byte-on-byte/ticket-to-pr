import { randomBytes } from "node:crypto";
import { input, select, checkbox, password, confirm } from "@inquirer/prompts";
import chalk from "chalk";
import type { IntegrationId } from "../integrations/types.js";

export interface IntegrationChoice {
  id: IntegrationId;
  name: string;
  description: string;
}

const AVAILABLE_INTEGRATIONS: IntegrationChoice[] = [
  { id: "github", name: "GitHub", description: "Create a GitHub App for PR creation" },
  { id: "zendesk", name: "Zendesk", description: "Connect Zendesk for ticket ingestion" },
  { id: "gchat", name: "Google Chat", description: "Connect Google Chat for ticket ingestion" },
];

export async function selectIntegrations(): Promise<IntegrationId[]> {
  const selected = await checkbox<IntegrationId>({
    message: "Select integrations to configure:",
    choices: AVAILABLE_INTEGRATIONS.map((i) => ({
      name: `${i.name.padEnd(12)} — ${i.description}`,
      value: i.id,
      checked: i.id === "github",
    })),
  });

  if (selected.length === 0) {
    console.log(chalk.yellow("  No integrations selected. Exiting."));
    process.exit(0);
  }

  return selected;
}

export async function askTenantId(): Promise<string> {
  return input({
    message: "Tenant ID:",
    default: "default",
  });
}

export async function askBaseUrl(defaultPort: number): Promise<string> {
  return input({
    message: "Service base URL:",
    default: `http://localhost:${defaultPort}`,
  });
}

export async function askEncryptionKey(currentKey?: string): Promise<string> {
  if (currentKey) {
    const keep = await confirm({
      message: "ENCRYPTION_KEY is already set. Keep the existing key?",
      default: true,
    });
    if (keep) return currentKey;
  }

  const choice = await select<"generate" | "enter">({
    message: "How would you like to set the encryption key?",
    choices: [
      { name: "Generate a new key automatically", value: "generate" },
      { name: "Enter an existing key", value: "enter" },
    ],
  });

  if (choice === "generate") {
    const key = randomBytes(32).toString("hex");
    console.log();
    console.log(chalk.yellow("  Save this key — you'll need it to decrypt stored credentials:"));
    console.log(chalk.bold(`  ENCRYPTION_KEY=${key}`));
    console.log();
    return key;
  }

  return password({
    message: "ENCRYPTION_KEY (64-char hex string):",
    validate: (val) => {
      if (!/^[0-9a-fA-F]{64}$/.test(val)) {
        return "Must be a 64-character hex string (32 bytes for AES-256)";
      }
      return true;
    },
  });
}

export async function askDatabaseUrl(currentUrl?: string): Promise<string> {
  if (currentUrl) {
    const keep = await confirm({
      message: `DATABASE_URL is already set (${maskConnectionString(currentUrl)}). Keep it?`,
      default: true,
    });
    if (keep) return currentUrl;
  }

  return input({
    message: "PostgreSQL connection string (DATABASE_URL):",
    default: "postgresql://localhost:5432/ticket_to_pr",
    validate: (val) => {
      if (!val.startsWith("postgresql://") && !val.startsWith("postgres://")) {
        return "Must be a valid PostgreSQL connection string";
      }
      return true;
    },
  });
}

function maskConnectionString(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      parsed.password = "***";
    }
    return parsed.toString();
  } catch {
    return "***";
  }
}
