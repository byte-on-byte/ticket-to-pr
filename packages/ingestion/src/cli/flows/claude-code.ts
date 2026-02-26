import { password, input } from "@inquirer/prompts";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { ClaudeCodeProvider } from "../../integrations/claude-code/provider.js";
import { heading, success, error, spinner } from "../ui.js";

export interface ClaudeCodeFlowResult {
  configured: boolean;
}

export async function runClaudeCodeFlow(
  provider: ClaudeCodeProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<ClaudeCodeFlowResult> {
  heading("Claude Code");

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
