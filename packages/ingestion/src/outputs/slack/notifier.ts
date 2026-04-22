import type { OutputChannel, OutputPayload } from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { SlackClient } from "../../sources/slack/client.js";
import { logger } from "../../shared/logger.js";

export class SlackNotifierChannel implements OutputChannel {
  readonly channelId = "slack-notifier";
  private client: SlackClient | null;
  private credentialResolver: CredentialResolver | null;

  constructor(config: Config, credentialResolver?: CredentialResolver) {
    this.client = config.SLACK_BOT_TOKEN
      ? new SlackClient(config.SLACK_BOT_TOKEN)
      : null;
    this.credentialResolver = credentialResolver ?? null;
  }

  canHandle(payload: OutputPayload): boolean {
    return (
      payload.source === "slack" &&
      !!payload.replyMetadata?.slack_channel &&
      !!payload.replyMetadata?.slack_thread_ts
    );
  }

  /**
   * Resolve a SlackClient — use env-var client if available, otherwise
   * look up the bot token from DB-stored credentials for this tenant.
   */
  private async ensureClient(tenantId: string): Promise<SlackClient | null> {
    if (this.client) return this.client;
    if (!this.credentialResolver) return null;

    try {
      const creds = await this.credentialResolver.resolve("slack", tenantId);
      if (creds.botToken) {
        return new SlackClient(creds.botToken);
      }
    } catch (err) {
      logger.warn({ tenantId, error: err }, "Failed to resolve Slack credentials from DB");
    }
    return null;
  }

  async deliver(payload: OutputPayload): Promise<void> {
    const channel = payload.replyMetadata!.slack_channel as string;
    const threadTs = payload.replyMetadata!.slack_thread_ts as string;
    const message = this.formatMessage(payload);

    const client = await this.ensureClient(payload.tenantId);
    if (!client) {
      logger.warn(
        { tenantId: payload.tenantId, channel },
        "No Slack bot token available — skipping notification",
      );
      return;
    }

    try {
      await client.postMessage(channel, message, threadTs);
      logger.info(
        { channel, threadTs, type: payload.type },
        "Slack notification sent",
      );
    } catch (err) {
      logger.error(
        { channel, threadTs, error: err },
        "Failed to send Slack notification",
      );
      throw err;
    }
  }

  private formatMessage(payload: OutputPayload): string {
    switch (payload.type) {
      case "answered": {
        const response = payload.agentResponse ?? payload.configResolution;
        return response ?? "Answer details were not available.";
      }

      case "resolved": {
        const response = payload.agentResponse ?? payload.configResolution;
        if (response) {
          return response;
        }
        return [
          "Looks like this was a config issue \u2014 I've resolved it.",
          "",
          payload.configResolution ?? "Resolution details not available.",
        ].join("\n");
      }

      case "pr_created": {
        const prLinks = this.collectPrLinks(payload);
        const fileCount = this.countFiles(payload);

        const lines = [
          `I've opened a draft PR for this \u2014 ${fileCount} file${fileCount !== 1 ? "s" : ""} changed.`,
        ];

        if (prLinks.length === 1) {
          lines.push("", prLinks[0]);
        } else if (prLinks.length > 1) {
          lines.push("", ...prLinks);
        }

        lines.push("", "Please review and merge when ready.");
        return lines.join("\n");
      }

      case "pr_updated": {
        const updatePrLinks = this.collectPrLinks(payload);
        const updateFileCount = this.countFiles(payload);

        const updateLines = [
          `I've pushed additional changes to the existing PR \u2014 ${updateFileCount} file${updateFileCount !== 1 ? "s" : ""} updated.`,
        ];

        if (updatePrLinks.length === 1) {
          updateLines.push("", updatePrLinks[0]);
        } else if (updatePrLinks.length > 1) {
          updateLines.push("", ...updatePrLinks);
        }

        updateLines.push("", "Please review the latest changes.");
        return updateLines.join("\n");
      }

      case "needs_input":
        return [
          "I have a question before I can proceed:",
          "",
          payload.agentQuestion ?? "Could you provide more details?",
          "",
          "Please reply in this thread and I'll continue working on it.",
        ].join("\n");

      case "failed":
        return [
          `I wasn't able to resolve this automatically \u2014 ${payload.failureReason ?? "something went wrong"}.`,
          "",
          "This one needs a human to take a look.",
        ].join("\n");

      case "needs_human":
        return [
          "I took a look but I'm not confident enough to open a PR for this one.",
          "",
          "Could someone review it manually?",
        ].join("\n");

      default:
        return `Status update: ${payload.type}`;
    }
  }

  private collectPrLinks(payload: OutputPayload): string[] {
    // Multi-repo PRs — use Slack mrkdwn link syntax
    if (payload.prUrls && Object.keys(payload.prUrls).length > 0) {
      return Object.entries(payload.prUrls).map(
        ([repo, url]) => `${repo}: <${url}>`,
      );
    }

    // Single PR
    if (payload.prUrl) {
      return [`<${payload.prUrl}>`];
    }

    return [];
  }

  private countFiles(payload: OutputPayload): number {
    if (payload.filesChanged) {
      return Object.values(payload.filesChanged).reduce((sum, files) => sum + files.length, 0);
    }
    if (payload.filesChangedSummary) {
      return Object.values(payload.filesChangedSummary).reduce((sum, files) => sum + files.length, 0);
    }
    return 0;
  }
}
