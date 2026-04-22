import type { OutputChannel, OutputPayload } from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { GChatClient } from "../../sources/gchat/client.js";
import { logger } from "../../shared/logger.js";

export class GChatNotifierChannel implements OutputChannel {
  readonly channelId = "gchat-notifier";
  private client: GChatClient | null;
  private credentialResolver: CredentialResolver | null;

  constructor(config: Config, credentialResolver?: CredentialResolver) {
    this.client =
      config.GCHAT_SERVICE_ACCOUNT_KEY_PATH ||
      (config.GCHAT_OAUTH_CLIENT_ID && config.GCHAT_OAUTH_CLIENT_SECRET && config.GCHAT_OAUTH_REFRESH_TOKEN)
        ? new GChatClient(config)
        : null;
    this.credentialResolver = credentialResolver ?? null;
  }

  canHandle(payload: OutputPayload): boolean {
    return (
      payload.source === "gchat" &&
      !!payload.replyMetadata?.gchat_space &&
      !!payload.replyMetadata?.gchat_thread
    );
  }

  /**
   * Resolve a GChatClient — use env-var client if available, otherwise
   * look up credentials from DB-stored credentials for this tenant.
   */
  private async ensureClient(tenantId: string): Promise<GChatClient | null> {
    if (this.client) return this.client;
    if (!this.credentialResolver) return null;

    try {
      const creds = await this.credentialResolver.resolve("gchat", tenantId);
      if (creds.serviceAccountKey || creds.serviceAccountKeyPath || creds.oauthClientId) {
        return GChatClient.fromCredentials({
          serviceAccountKey: creds.serviceAccountKey ?? creds.serviceAccountKeyPath,
          oauthClientId: creds.oauthClientId,
          oauthClientSecret: creds.oauthClientSecret,
          oauthRefreshToken: creds.oauthRefreshToken ?? creds.googleRefreshToken,
          oauthAccessToken: creds.googleAccessToken,
        });
      }
    } catch (err) {
      logger.warn({ tenantId, error: err }, "Failed to resolve GChat credentials from DB");
    }
    return null;
  }

  async deliver(payload: OutputPayload): Promise<void> {
    const spaceName = payload.replyMetadata!.gchat_space as string;
    const threadName = payload.replyMetadata!.gchat_thread as string;
    const message = this.formatMessage(payload);

    const client = await this.ensureClient(payload.tenantId);
    if (!client) {
      logger.warn(
        { tenantId: payload.tenantId, spaceName },
        "No GChat credentials available — skipping notification",
      );
      return;
    }

    try {
      await client.postThreadReply(spaceName, threadName, message);
      logger.info(
        { spaceName, threadName, type: payload.type },
        "GChat notification sent",
      );
    } catch (err) {
      logger.error(
        { spaceName, threadName, error: err },
        "Failed to send GChat notification",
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
          "Looks like this was a config issue — I've resolved it.",
          "",
          payload.configResolution ?? "Resolution details not available.",
        ].join("\n");
      }

      case "pr_created": {
        const prLinks = this.collectPrLinks(payload);
        const fileCount = this.countFiles(payload);

        const lines = fileCount > 0
          ? [`I've opened a draft PR for this — ${fileCount} file${fileCount !== 1 ? "s" : ""} changed.`]
          : ["I've opened a draft PR for this."];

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

        const updateLines = updateFileCount > 0
          ? [`I've pushed additional changes to the existing PR — ${updateFileCount} file${updateFileCount !== 1 ? "s" : ""} updated.`]
          : ["I've pushed additional changes to the existing PR."];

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
          `I wasn't able to resolve this automatically — ${payload.failureReason ?? "something went wrong"}.`,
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
    // Multi-repo PRs
    if (payload.prUrls && Object.keys(payload.prUrls).length > 0) {
      return Object.entries(payload.prUrls).map(
        ([repo, url]) => `${repo}: ${url}`,
      );
    }

    // Single PR
    if (payload.prUrl) {
      return [payload.prUrl];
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
