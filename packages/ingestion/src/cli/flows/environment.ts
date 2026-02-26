import { select, input, password, confirm } from "@inquirer/prompts";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { environmentConfigs } from "../../db/schema.js";
import { heading, success, error, info, spinner } from "../ui.js";

export interface EnvironmentFlowResult {
  configured: boolean;
  backend?: string;
  name?: string;
}

export async function runEnvironmentFlow(
  db: NodePgDatabase<any>,
  tenantId: string,
): Promise<EnvironmentFlowResult> {
  heading("Dev Environment");

  const backend = await select<"local" | "docker" | "ssh" | "e2b">({
    message: "Select environment backend:",
    choices: [
      { name: "Local (run on host)", value: "local" },
      { name: "Docker (containerized)", value: "docker" },
      { name: "SSH (remote server)", value: "ssh" },
      { name: "E2B (cloud sandbox)", value: "e2b" },
    ],
  });

  let config: Record<string, unknown> = {};

  switch (backend) {
    case "local":
      info("No additional configuration needed for local backend.");
      break;

    case "docker": {
      const image = await input({
        message: "Docker image (leave empty for default):",
        default: "",
      });
      const memoryStr = await input({
        message: "Memory limit in MB (leave empty for default):",
        default: "",
      });
      if (image) config.image = image;
      if (memoryStr) config.memory_mb = parseInt(memoryStr, 10);
      break;
    }

    case "ssh": {
      const host = await input({
        message: "SSH host:",
        validate: (val) => (val.length > 0 ? true : "Host is required"),
      });
      const port = await input({
        message: "SSH port:",
        default: "22",
      });
      const username = await input({
        message: "SSH username:",
        default: "ubuntu",
      });
      const privateKeyPath = await input({
        message: "Private key file path (leave empty for ~/.ssh auto-discovery):",
        default: "",
      });

      config.host = host;
      if (port && port !== "22") config.port = parseInt(port, 10);
      if (username) config.username = username;

      if (privateKeyPath) {
        const { readFile } = await import("node:fs/promises");
        try {
          const keyContent = await readFile(privateKeyPath, "utf-8");
          config.private_key = keyContent;
        } catch {
          error(`Could not read key file: ${privateKeyPath}`);
          return { configured: false };
        }
      }
      break;
    }

    case "e2b": {
      const apiKey = await password({
        message: "E2B API key:",
        validate: (val) => (val.length > 0 ? true : "API key is required"),
      });
      const template = await input({
        message: "Template ID (leave empty for default):",
        default: "",
      });
      const timeoutStr = await input({
        message: "Timeout in seconds (leave empty for default):",
        default: "",
      });

      config.api_key = apiKey;
      if (template) config.template_id = template;
      if (timeoutStr) config.timeout_seconds = parseInt(timeoutStr, 10);
      break;
    }
  }

  const defaultNames: Record<string, string> = {
    local: "Local Dev",
    docker: "Docker Dev",
    ssh: "SSH Remote",
    e2b: "E2B Cloud",
  };

  const name = await input({
    message: "Environment name:",
    default: defaultNames[backend] || backend,
  });

  // Check if any environments already exist
  const existing = await db
    .select()
    .from(environmentConfigs)
    .where(eq(environmentConfigs.tenantId, tenantId));

  const isDefault = await confirm({
    message: "Set as default environment?",
    default: existing.length === 0,
  });

  // Unset previous default if needed
  if (isDefault) {
    for (const cfg of existing) {
      if (cfg.isDefault) {
        await db
          .update(environmentConfigs)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(eq(environmentConfigs.id, cfg.id));
      }
    }
  }

  // Store in database
  const storeSpin = spinner("Saving environment config...");
  try {
    await db.insert(environmentConfigs).values({
      tenantId,
      backend,
      name,
      config,
      capabilities: [],
      isDefault,
    });
    storeSpin.succeed("Environment config saved");
  } catch (err) {
    storeSpin.fail("Failed to save environment config");
    error(err instanceof Error ? err.message : "Database error");
    return { configured: false };
  }

  success(`${name} (${backend}) configured${isDefault ? " as default" : ""}`);
  return { configured: true, backend, name };
}
