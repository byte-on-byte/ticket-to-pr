import { select, password, input } from "@inquirer/prompts";
import { execSync } from "node:child_process";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { CodexProvider } from "../../integrations/codex/provider.js";
import { heading, success, error, info, spinner } from "../ui.js";

export interface CodexFlowResult {
  configured: boolean;
  method?: string;
}

export async function runCodexFlow(
  provider: CodexProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<CodexFlowResult> {
  heading("Codex");

  const authMethod = await select<"api_key" | "device_code">({
    message: "How would you like to authenticate?",
    choices: [
      { name: "API key", value: "api_key", description: "Enter an OpenAI API key" },
      { name: "Device code login (ChatGPT)", value: "device_code", description: "Log in via browser" },
    ],
  });

  if (authMethod === "api_key") {
    const apiKey = await password({
      message: "OpenAI API key:",
      validate: (val) => (val.length > 0 ? true : "API key is required"),
    });

    const model = await input({
      message: "Model override (leave empty for default):",
      default: "",
    });

    const credentials: Record<string, string> = { apiKey, authMethod: "api_key" };
    if (model) credentials.model = model;

    // Validate
    const validateSpin = spinner("Validating credentials...");
    const validation = await provider.validateCredentials(credentials);
    if (!validation.valid) {
      validateSpin.fail(`Validation failed: ${validation.error}`);
      error("Could not connect to OpenAI. Check your API key.");
      return { configured: false };
    }
    validateSpin.succeed("API key validated");

    // Store
    const storeSpin = spinner("Storing credentials...");
    await credentialResolver.store("codex", tenantId, credentials);
    storeSpin.succeed("Credentials stored encrypted in database");

    success("Codex configured with API key");
    return { configured: true, method: "api_key" };
  }

  // Device code flow — delegate to codex CLI
  info("Starting device code login via Codex CLI...");
  info("A browser window will open for authentication.");

  try {
    execSync("codex login --device-auth", { stdio: "inherit" });
  } catch {
    error("Codex login failed or was cancelled.");
    return { configured: false };
  }

  const model = await input({
    message: "Model override (leave empty for default):",
    default: "",
  });

  const credentials: Record<string, string> = { authMethod: "oauth" };
  if (model) credentials.model = model;

  const storeSpin = spinner("Storing configuration...");
  await credentialResolver.store("codex", tenantId, credentials);
  storeSpin.succeed("Configuration stored");

  success("Codex configured with device code login");
  return { configured: true, method: "device_code" };
}
