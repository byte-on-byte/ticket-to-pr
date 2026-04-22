import { checkbox, confirm } from "@inquirer/prompts";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { IntegrationRegistry } from "../../integrations/registry.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import type { Config } from "../../config.js";
import type { SlackProvider } from "../../integrations/slack/provider.js";
import type { ZendeskProvider } from "../../integrations/zendesk/provider.js";
import type { GChatProvider } from "../../integrations/gchat/provider.js";
import { runSlackFlow } from "../flows/slack.js";
import { runZendeskFlow } from "../flows/zendesk.js";
import { runGChatFlow } from "../flows/gchat.js";
import { heading, success, info, warn } from "../ui.js";
import type { OnboardingState } from "../onboarding-state.js";
import { resolveOperationalTenantId } from "../../services/tenant-context.js";

export async function runWebhooksStep(
  state: OnboardingState,
  db: NodePgDatabase<any>,
  config: Config,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
  tenantResolver: TenantResolver,
): Promise<void> {
  heading("Step 7 · Webhook Sources");

  const tenantId = await resolveOperationalTenantId(db, {
    explicitTenantId: state.metadata.tenantId,
  });
  const baseUrl = state.metadata.baseUrl || `http://localhost:${config.PORT}`;

  const wantSources = await confirm({
    message: "Configure webhook sources (Slack, Zendesk, Google Chat)?",
    default: true,
  });

  if (!wantSources) {
    info("Skipping webhook configuration. You can set them up later.");
    return;
  }

  info("Use Space to select sources, then Enter to confirm.");
  console.log();

  const sources = await checkbox<"slack" | "zendesk" | "gchat">({
    message: "Select sources (Space to toggle, Enter to confirm)",
    choices: [
      { name: "Slack", value: "slack" },
      { name: "Zendesk", value: "zendesk" },
      { name: "Google Chat", value: "gchat" },
    ],
  });

  if (sources.length === 0) {
    warn("No sources selected. You can set them up later.");
    return;
  }

  const configured: string[] = [];

  for (const source of sources) {
    switch (source) {
      case "slack": {
        const provider = registry.get("slack") as SlackProvider | undefined;
        if (provider) {
          const result = await runSlackFlow(provider, credentialResolver, tenantId, baseUrl, tenantResolver);
          if (result.configured) configured.push("Slack");
        }
        break;
      }
      case "zendesk": {
        const provider = registry.get("zendesk") as ZendeskProvider | undefined;
        if (provider) {
          const result = await runZendeskFlow(provider, credentialResolver, tenantId, baseUrl);
          if (result.configured) configured.push("Zendesk");
        }
        break;
      }
      case "gchat": {
        const provider = registry.get("gchat") as GChatProvider | undefined;
        if (provider) {
          const result = await runGChatFlow(provider, credentialResolver, config, tenantId, baseUrl);
          if (result.configured) configured.push("Google Chat");
        }
        break;
      }
    }
  }

  state.metadata.webhookSources = configured;

  if (configured.length > 0) {
    success(`Configured: ${configured.join(", ")}`);
  } else {
    info("No webhook sources were configured.");
  }
}
