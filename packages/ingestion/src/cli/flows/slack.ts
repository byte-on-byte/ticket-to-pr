import { select, input, password, confirm } from "@inquirer/prompts";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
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
  tenantResolver?: TenantResolver,
): Promise<SlackFlowResult> {
  heading("Slack");

  const method = await select<"create" | "existing">({
    message: "How would you like to configure Slack?",
    choices: [
      { name: "Create a new Slack App (opens browser)", value: "create" },
      { name: "Use an existing Slack App (enter credentials)", value: "existing" },
    ],
  });

  if (method === "create") {
    return runCreateFlow(provider, credentialResolver, tenantId, baseUrl, tenantResolver);
  }

  return runExistingFlow(provider, credentialResolver, tenantId, baseUrl, tenantResolver);
}

/**
 * Guide the user through creating a brand-new Slack App via manifest,
 * then collect the OAuth token and signing secret.
 */
async function runCreateFlow(
  provider: SlackProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
  tenantResolver?: TenantResolver,
): Promise<SlackFlowResult> {
  const appName = await input({
    message: "App name for your Slack bot:",
    default: "ticket-to-pr",
    validate: (val) => (val.trim().length > 0 ? true : "App name is required"),
  });

  const manifest = buildSlackManifest(appName.trim(), baseUrl);
  const manifestYaml = JSON.stringify(manifest);
  const createUrl = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(manifestYaml)}`;

  console.log();
  info("Opening browser to create your Slack App...");
  info("This will pre-fill the app manifest with the correct settings.");
  console.log();

  try {
    const open = (await import("open")).default;
    await open(createUrl);
  } catch {
    info("Could not open browser automatically.");
  }

  info("If the browser didn't open, visit this URL:");
  console.log(`    ${createUrl}`);
  console.log();

  info("In the browser:");
  console.log("    1. Review the manifest and click \"Create\"");
  console.log("    2. Go to \"OAuth & Permissions\" in the sidebar");
  console.log("    3. Click \"Install to Workspace\" and authorize");
  console.log("    4. Copy the \"Bot User OAuth Token\" (starts with xoxb-)");
  console.log();

  const botToken = await password({
    message: "Paste the Bot User OAuth Token (xoxb-...):",
    validate: (val) => {
      if (!val) return "Bot token is required";
      if (!val.startsWith("xoxb-")) return "Token should start with xoxb-";
      return true;
    },
  });

  console.log();
  info("Now go to \"Basic Information\" in the sidebar:");
  console.log("    Scroll to \"App Credentials\" and copy the \"Signing Secret\"");
  console.log();

  const signingSecret = await password({
    message: "Paste the Signing Secret:",
    validate: (val) => (val.length > 0 ? true : "Signing secret is required"),
  });

  return storeAndFinish(provider, credentialResolver, tenantId, baseUrl, botToken, signingSecret, tenantResolver);
}

/**
 * User already has a Slack App — just collect bot token and signing secret.
 */
async function runExistingFlow(
  provider: SlackProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
  tenantResolver?: TenantResolver,
): Promise<SlackFlowResult> {
  console.log();
  info("You can find these values in your Slack App settings:");
  console.log("    https://api.slack.com/apps");
  console.log("    Bot Token:      OAuth & Permissions → Bot User OAuth Token");
  console.log("    Signing Secret: Basic Information → App Credentials");
  console.log();

  const botToken = await password({
    message: "Bot User OAuth Token (xoxb-...):",
    validate: (val) => {
      if (!val) return "Bot token is required";
      if (!val.startsWith("xoxb-")) return "Token should start with xoxb-";
      return true;
    },
  });

  const signingSecret = await password({
    message: "Signing Secret:",
    validate: (val) => (val.length > 0 ? true : "Signing secret is required"),
  });

  return storeAndFinish(provider, credentialResolver, tenantId, baseUrl, botToken, signingSecret, tenantResolver);
}

/**
 * Validate, store, and print next steps.
 */
async function storeAndFinish(
  provider: SlackProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
  botToken: string,
  signingSecret: string,
  tenantResolver?: TenantResolver,
): Promise<SlackFlowResult> {
  const credentials: Record<string, string> = {
    botToken,
    signingSecret,
  };

  // Validate and get team_id for source connection mapping
  const validateSpin = spinner("Validating Slack credentials...");
  const { SlackClient } = await import("../../sources/slack/client.js");
  const client = new SlackClient(botToken);
  const authResult = await client.authTest();

  if (!authResult.ok) {
    validateSpin.fail(`Validation failed: ${authResult.error}`);

    const storeAnyway = await confirm({ message: "Store anyway?", default: false });
    if (!storeAnyway) return { configured: false };
  } else {
    validateSpin.succeed("Bot token verified");
  }

  // Store
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("slack", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  // Register source connection so Slack team_id resolves to this tenant at runtime
  if (tenantResolver && authResult.teamId) {
    await tenantResolver.resolve("slack", authResult.teamId, {
      explicitTenantId: tenantId,
      metadata: { slack_team: authResult.teamId },
    });
    info(`Slack workspace ${authResult.team ?? authResult.teamId} linked to tenant "${tenantId}"`);
  }

  // Display webhook setup instructions
  console.log();
  info("Configure Event Subscriptions in your Slack App settings:");
  console.log(`    https://api.slack.com/apps`);
  console.log();
  info("Set the Request URL to:");
  console.log(`    ${baseUrl}/webhooks/slack`);
  console.log();
  info("Subscribe to bot events:");
  console.log("    app_mention");
  console.log("    message.channels");
  console.log("    message.groups");
  console.log("    message.im");
  console.log("    message.mpim");
  console.log();
  info("Invite the bot to channels:");
  console.log("    /invite @YourBotName");
  console.log();

  success("Slack configured");

  return { configured: true, team: undefined };
}

/**
 * Build a Slack App manifest with the correct webhook URL and permissions.
 */
function buildSlackManifest(appName: string, baseUrl: string): Record<string, unknown> {
  return {
    display_information: {
      name: appName,
      description: "Turns support tickets into pull requests",
      background_color: "#0f1117",
    },
    features: {
      bot_user: {
        display_name: appName,
        always_online: true,
      },
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read",
          "chat:write",
          "channels:join",
          "channels:history",
          "files:read",
          "groups:history",
          "im:history",
          "mpim:history",
          "users:read",
        ],
      },
    },
    settings: {
      event_subscriptions: {
        request_url: `${baseUrl}/webhooks/slack`,
        bot_events: [
          "app_mention",
          "message.channels",
          "message.groups",
          "message.im",
          "message.mpim",
        ],
      },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}
