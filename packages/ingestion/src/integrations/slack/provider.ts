import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
  AutomationResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import { SlackClient } from "../../sources/slack/client.js";
import { logger } from "../../shared/logger.js";

export class SlackProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "slack",
    name: "Slack",
    description:
      "Connect Slack to receive @mentions as tickets and continue working from thread replies. Requires a Slack App with Event Subscriptions.",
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
  private tenantResolver: TenantResolver | null = null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
  ) {}

  setCredentialResolver(resolver: CredentialResolver): void {
    this.credentialResolver = resolver;
  }

  setTenantResolver(resolver: TenantResolver): void {
    this.tenantResolver = resolver;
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
          const channelAccess = await client.checkChannelAccess();
          return {
            healthy: true,
            message: channelAccess.ok
              ? `Connected to workspace: ${result.team ?? "unknown"} with channel/thread access`
              : `Connected to workspace: ${result.team ?? "unknown"}; thread history reads need additional scopes or channel membership (${channelAccess.error ?? "unknown_error"})`,
            details: {
              team: result.team,
              threadHistoryEnabled: channelAccess.ok,
              threadAccessError: channelAccess.ok ? null : (channelAccess.error ?? "unknown_error"),
            },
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

  async performSetupAutomation(
    tenantId: string,
    credentials: Record<string, string>,
    baseUrl: string,
  ): Promise<AutomationResult> {
    const botToken = credentials.botToken;
    if (!botToken) {
      return { success: false, message: "Missing bot token — cannot create source connection" };
    }

    try {
      const client = new SlackClient(botToken);
      const result = await client.authTest();
      if (!result.ok || !result.teamId) {
        return {
          success: false,
          message: `Slack auth.test failed: ${result.error ?? "missing team_id"}`,
        };
      }

      // Create source connection so incoming webhooks resolve to this tenant
      if (this.tenantResolver) {
        await this.tenantResolver.resolve("slack", result.teamId, {
          explicitTenantId: tenantId,
          metadata: { slack_team: result.teamId },
        });
        logger.info(
          { tenantId, teamId: result.teamId, team: result.team },
          "Slack source connection created via admin API",
        );
      } else {
        logger.warn("TenantResolver not set on SlackProvider — skipping source connection creation");
      }

      return {
        success: true,
        message: `Linked Slack workspace "${result.team ?? result.teamId}" to tenant "${tenantId}"`,
        manualSteps: [
          "Configure Event Subscriptions in your Slack App settings: https://api.slack.com/apps",
          `Set the Request URL to: ${baseUrl}/webhooks/slack`,
          "Subscribe to bot events: app_mention, message.channels, message.groups, message.im, message.mpim",
          "Invite the bot to the channels you want it to watch.",
        ],
      };
    } catch (err) {
      return {
        success: false,
        message: `Failed to create source connection: ${err instanceof Error ? err.message : "unknown error"}`,
      };
    }
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("slack", tenantId);
    }
  }
}
