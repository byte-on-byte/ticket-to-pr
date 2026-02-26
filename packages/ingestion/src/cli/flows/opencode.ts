import { select, password, input } from "@inquirer/prompts";
import { execSync } from "node:child_process";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { OpenCodeProvider } from "../../integrations/opencode/provider.js";
import { heading, success, error, info, spinner } from "../ui.js";

export interface OpenCodeFlowResult {
  configured: boolean;
  method?: string;
}

export async function runOpenCodeFlow(
  provider: OpenCodeProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<OpenCodeFlowResult> {
  heading("OpenCode");

  const authMethod = await select<"api_key" | "device_code">({
    message: "How would you like to authenticate?",
    choices: [
      { name: "API key", value: "api_key", description: "Enter a provider API key" },
      { name: "Device code login (GitHub Copilot)", value: "device_code", description: "Log in via browser" },
    ],
  });

  if (authMethod === "api_key") {
    const providerName = await input({
      message: "Provider (copilot, openai, anthropic):",
      default: "copilot",
    });

    const apiKey = await password({
      message: "API key:",
      validate: (val) => (val.length > 0 ? true : "API key is required"),
    });

    const model = await input({
      message: "Model override (leave empty for default):",
      default: "",
    });

    const credentials: Record<string, string> = {
      apiKey,
      provider: providerName,
      authMethod: "api_key",
    };
    if (model) credentials.model = model;

    // Validate
    const validateSpin = spinner("Validating credentials...");
    const validation = await provider.validateCredentials(credentials);
    if (!validation.valid) {
      validateSpin.fail(`Validation failed: ${validation.error}`);
      error("Credentials validation failed.");
      return { configured: false };
    }
    validateSpin.succeed("Credentials validated");

    // Store
    const storeSpin = spinner("Storing credentials...");
    await credentialResolver.store("opencode", tenantId, credentials);
    storeSpin.succeed("Credentials stored encrypted in database");

    success(`OpenCode configured with ${providerName} API key`);
    return { configured: true, method: "api_key" };
  }

  // Device code flow — delegate to opencode CLI
  info("Starting device code login via OpenCode CLI...");
  info("A browser window will open for GitHub Copilot authentication.");

  try {
    execSync("opencode auth login", { stdio: "inherit" });
  } catch {
    error("OpenCode login failed or was cancelled.");
    return { configured: false };
  }

  const model = await input({
    message: "Model override (leave empty for default):",
    default: "",
  });

  const credentials: Record<string, string> = {
    provider: "copilot",
    authMethod: "oauth",
  };
  if (model) credentials.model = model;

  const storeSpin = spinner("Storing configuration...");
  await credentialResolver.store("opencode", tenantId, credentials);
  storeSpin.succeed("Configuration stored");

  success("OpenCode configured with GitHub Copilot login");
  return { configured: true, method: "device_code" };
}
