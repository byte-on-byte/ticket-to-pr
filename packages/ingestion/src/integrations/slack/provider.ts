import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { SlackClient } from "../../sources/slack/client.js";
import { logger } from "../../shared/logger.js";

export class SlackProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "slack",
    name: "Slack",
    description:
      "Connect Slack to receive @mentions as tickets. Requires a Slack App with Event Subscriptions.",
    icon: "slack",
    category: "source",
    setupMethods: ["api_key"],
    configFields: [
      {
        key: "botToken",
        label: "Bot User OAuth Token",
        type: "password",
        required: true,
        helpText: "Found under OAuth & Permissions in your Slack App settings (xoxb-...)",
      },
      {
        key: "signingSecret",
        label: "Signing Secret",
        type: "password",
        required: true,
        helpText: "Found under Basic Information > App Credentials",
      },
    ],
    docsUrl: "https://api.slack.com/apis/events-api",
  };

  private credentialResolver: CredentialResolver | null = null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
  ) {}

  setCredentialResolver(resolver: CredentialResolver): void {
    this.credentialResolver = resolver;
  }

  async initialize(_credentials: Record<string, string>): Promise<void> {
    // Stateless
  }

  registerRoutes(_app: FastifyInstance): void {
    // No custom routes needed — simple API key setup via admin UI's generic form
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("slack", tenantId)
      : {};

    const hasBotToken = !!creds.botToken || !!this.config.SLACK_BOT_TOKEN;
    const hasSigningSecret = !!creds.signingSecret || !!this.config.SLACK_SIGNING_SECRET;

    if (!hasBotToken && !hasSigningSecret) {
      return {
        healthy: false,
        message: "Slack not configured",
        checkedAt: new Date().toISOString(),
      };
    }

    // Try to verify the bot token via auth.test
    const token = creds.botToken ?? this.config.SLACK_BOT_TOKEN;
    if (token) {
      try {
        const client = new SlackClient(token);
        const result = await client.authTest();
        if (result.ok) {
          return {
            healthy: true,
            message: `Connected to workspace: ${result.team ?? "unknown"}`,
            details: { team: result.team },
            checkedAt: new Date().toISOString(),
          };
        }
        return {
          healthy: false,
          message: `Slack auth failed: ${result.error ?? "unknown error"}`,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          healthy: false,
          message: `Slack auth check failed: ${err instanceof Error ? err.message : "unknown error"}`,
          checkedAt: new Date().toISOString(),
        };
      }
    }

    return {
      healthy: hasSigningSecret,
      message: hasSigningSecret
        ? "Slack partially configured (signing secret only, missing bot token)"
        : "Slack not fully configured",
      checkedAt: new Date().toISOString(),
    };
  }

  async validateCredentials(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }> {
    const botToken = credentials.botToken;
    if (!botToken) {
      return { valid: false, error: "Missing bot token" };
    }

    if (!credentials.signingSecret) {
      return { valid: false, error: "Missing signing secret" };
    }

    try {
      const client = new SlackClient(botToken);
      const result = await client.authTest();
      if (result.ok) {
        return { valid: true };
      }
      return { valid: false, error: `Slack auth failed: ${result.error}` };
    } catch (err) {
      return {
        valid: false,
        error: `Failed to verify bot token: ${err instanceof Error ? err.message : "unknown error"}`,
      };
    }
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("slack", tenantId);
    }
  }
}
