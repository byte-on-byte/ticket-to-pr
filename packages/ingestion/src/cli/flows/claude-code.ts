import { password, input, select } from "@inquirer/prompts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { ClaudeCodeProvider } from "../../integrations/claude-code/provider.js";
import { heading, success, error, spinner, info } from "../ui.js";

export interface ClaudeCodeFlowResult {
  configured: boolean;
}

export async function runClaudeCodeFlow(
  provider: ClaudeCodeProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<ClaudeCodeFlowResult> {
  heading("Claude Code");

  const authMethod = await select({
    message: "Authentication method:",
    choices: [
      {
        value: "api_key",
        name: "API Key — pay-per-use via Anthropic API key",
      },
      {
        value: "oauth",
        name: "OAuth — use Claude Pro/Max subscription quota",
      },
    ],
  });

  if (authMethod === "oauth") {
    return runOAuthFlow(provider, credentialResolver, tenantId);
  }

  return runApiKeyFlow(provider, credentialResolver, tenantId);
}

async function runApiKeyFlow(
  provider: ClaudeCodeProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<ClaudeCodeFlowResult> {
  const apiKey = await password({
    message: "Anthropic API key:",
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
    error("Could not connect to Anthropic API. Check your API key.");
    return { configured: false };
  }
  validateSpin.succeed("API key validated");

  // Store
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("claude_code", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  success("Claude Code configured");
  return { configured: true };
}

async function runOAuthFlow(
  provider: ClaudeCodeProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<ClaudeCodeFlowResult> {
  info("OAuth uses your Claude Pro/Max subscription instead of API credits.");
  info("Tokens are auto-refreshed before each agent run.");

  // Try reading from Claude Code's local credential file
  let accessToken = "";
  let refreshToken = "";
  let expiresAt = "";

  const credFilePath = join(homedir(), ".claude", ".credentials.json");
  try {
    const raw = await readFile(credFilePath, "utf-8");
    const credData = JSON.parse(raw);
    if (credData.accessToken && credData.refreshToken) {
      info(`Found tokens in ${credFilePath}`);
      accessToken = credData.accessToken;
      refreshToken = credData.refreshToken;
      expiresAt = credData.expiresAt?.toString() ?? "";
    }
  } catch {
    // File doesn't exist or parse failed — fall through to manual entry
  }

  if (!accessToken) {
    info("Run 'claude login' locally first, or paste tokens manually.");
    info("Access tokens start with sk-ant-oat01-, refresh tokens with sk-ant-ort01-");

    accessToken = await password({
      message: "OAuth access token (sk-ant-oat01-...):",
      validate: (val) => {
        if (!val) return "Access token is required";
        if (!val.startsWith("sk-ant-oat01-")) return "Must start with sk-ant-oat01-";
        return true;
      },
    });

    refreshToken = await password({
      message: "OAuth refresh token (sk-ant-ort01-...):",
      validate: (val) => {
        if (!val) return "Refresh token is required";
        if (!val.startsWith("sk-ant-ort01-")) return "Must start with sk-ant-ort01-";
        return true;
      },
    });

    expiresAt = await input({
      message: "Token expiry (Unix timestamp, leave empty if unknown):",
      default: "",
    });
  }

  const model = await input({
    message: "Model override (leave empty for default):",
    default: "",
  });

  const credentials: Record<string, string> = {
    authMethod: "oauth",
    accessToken,
    refreshToken,
  };
  if (expiresAt) credentials.expiresAt = expiresAt;
  if (model) credentials.model = model;

  // Validate
  const validateSpin = spinner("Validating OAuth tokens...");
  const validation = await provider.validateCredentials(credentials);
  if (!validation.valid) {
    validateSpin.fail(`Validation failed: ${validation.error}`);
    error("Invalid OAuth tokens. Check the token prefixes.");
    return { configured: false };
  }
  validateSpin.succeed("OAuth tokens validated");

  // Store
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("claude_code", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  success("Claude Code configured with OAuth (Pro/Max subscription)");
  return { configured: true };
}
