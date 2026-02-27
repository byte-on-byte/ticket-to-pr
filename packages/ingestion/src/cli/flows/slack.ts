import { password } from "@inquirer/prompts";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { SlackProvider } from "../../integrations/slack/provider.js";
import { heading, success, error, info, spinner } from "../ui.js";

export interface SlackFlowResult {
  configured: boolean;
  team?: string;
}

export async function runSlackFlow(
  provider: SlackProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
): Promise<SlackFlowResult> {
  heading("Slack");

  const botToken = await password({
    message: "Bot User OAuth Token (xoxb-...):",
    validate: (val) => {
      if (!val) return "Bot token is required";
      if (!val.startsWith("xoxb-")) return "Bot token should start with xoxb-";
      return true;
    },
  });

  const signingSecret = await password({
    message: "Signing Secret:",
    validate: (val) => (val.length > 0 ? true : "Signing secret is required"),
  });

  const credentials: Record<string, string> = {
    botToken,
    signingSecret,
  };

  // Validate
  const validateSpin = spinner("Validating Slack credentials...");
  const validation = await provider.validateCredentials(credentials);
  if (!validation.valid) {
    validateSpin.fail(`Validation failed: ${validation.error}`);
    return { configured: false };
  }
  validateSpin.succeed("Bot token verified");

  // Store
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("slack", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  // Display webhook info and next steps
  console.log();
  info("Configure Event Subscriptions in your Slack App settings:");
  console.log(`    https://api.slack.com/apps`);
  console.log();
  info("Set the Request URL to:");
  console.log(`    ${baseUrl}/webhooks/slack`);
  console.log();
  info("Subscribe to bot events:");
  console.log("    app_mention");
  console.log();
  info("Invite the bot to channels:");
  console.log("    /invite @YourBotName");
  console.log();

  success("Slack configured");

  return { configured: true, team: undefined };
}
