import { input, password } from "@inquirer/prompts";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { ZendeskProvider } from "../../integrations/zendesk/provider.js";
import { heading, success, error, info, spinner } from "../ui.js";

export interface ZendeskFlowResult {
  configured: boolean;
  subdomain?: string;
}

export async function runZendeskFlow(
  provider: ZendeskProvider,
  credentialResolver: CredentialResolver,
  tenantId: string,
  baseUrl: string,
): Promise<ZendeskFlowResult> {
  heading("Zendesk");

  const subdomain = await input({
    message: "Zendesk subdomain:",
    validate: (val) => {
      if (!/^[a-z0-9-]+$/.test(val)) {
        return "Must be a valid subdomain (lowercase letters, numbers, hyphens)";
      }
      return true;
    },
  });

  const email = await input({
    message: "Agent email:",
    validate: (val) => (val.includes("@") ? true : "Must be a valid email"),
  });

  const apiToken = await password({
    message: "API token:",
    validate: (val) => (val.length > 0 ? true : "API token is required"),
  });

  const credentials: Record<string, string> = {
    subdomain,
    email,
    apiToken,
  };

  // Validate credentials
  const validateSpin = spinner("Validating credentials...");
  const validation = await provider.validateCredentials(credentials);
  if (!validation.valid) {
    validateSpin.fail(`Validation failed: ${validation.error}`);
    error("Could not connect to Zendesk. Check your subdomain, email, and API token.");
    return { configured: false };
  }
  validateSpin.succeed("Credentials validated");

  // Run setup automation (create webhook + trigger)
  const automationSpin = spinner("Creating webhook and trigger...");
  const automationResult = await provider.performSetupAutomation(
    tenantId,
    credentials,
    baseUrl,
  );

  if (automationResult.success) {
    automationSpin.succeed("Webhook and trigger created");

    // Merge automation-generated credentials (webhookSecret, webhookId)
    if (automationResult.credentials) {
      Object.assign(credentials, automationResult.credentials);
    }

    if (automationResult.manualSteps?.length) {
      console.log();
      info("Manual steps required:");
      for (const step of automationResult.manualSteps) {
        console.log(`    - ${step}`);
      }
    }
  } else {
    automationSpin.warn("Automation partially completed");
    info(automationResult.message);
    if (automationResult.credentials) {
      Object.assign(credentials, automationResult.credentials);
    }
  }

  // Store credentials
  const storeSpin = spinner("Storing credentials...");
  await credentialResolver.store("zendesk", tenantId, credentials);
  storeSpin.succeed("Credentials stored encrypted in database");

  success(`Connected to ${subdomain}.zendesk.com`);

  return { configured: true, subdomain };
}
