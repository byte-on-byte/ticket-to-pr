import type { OutputChannel, OutputPayload } from "../types.js";
import type { Config } from "../../config.js";
import { ZendeskClient } from "../../sources/zendesk/client.js";
import { logger } from "../../shared/logger.js";

export class ZendeskNotifierChannel implements OutputChannel {
  readonly channelId = "zendesk-notifier";
  private client: ZendeskClient;

  constructor(config: Config) {
    this.client = new ZendeskClient(config);
  }

  canHandle(payload: OutputPayload): boolean {
    return payload.source === "zendesk" && !!payload.replyMetadata?.zendesk_ticket_id;
  }

  async deliver(payload: OutputPayload): Promise<void> {
    const ticketId = payload.replyMetadata!.zendesk_ticket_id as string;
    const message = this.formatMessage(payload);

    try {
      await this.client.postInternalNote(ticketId, message);
      logger.info(
        { ticketId, type: payload.type },
        "Zendesk notification sent",
      );
    } catch (err) {
      logger.error(
        { ticketId, error: err },
        "Failed to send Zendesk notification",
      );
      throw err;
    }
  }

  private formatMessage(payload: OutputPayload): string {
    switch (payload.type) {
      case "resolved":
      case "answered":
        return [
          "**[Ticket-to-PR Agent] Issue Resolved**",
          "",
          payload.agentResponse ?? payload.configResolution ?? "Resolution details not available.",
          "",
          `Classification: ${payload.classification}`,
        ].join("\n");

      case "pr_created": {
        const prLinks = this.collectPrLinks(payload);
        const fileCount = this.countFiles(payload);
        const fileSuffix = fileCount > 0 ? ` (${fileCount} file${fileCount !== 1 ? "s" : ""} changed)` : "";
        const lines = [
          "**[Ticket-to-PR Agent] PR Created**",
          "",
          `A pull request has been created to address this ticket${fileSuffix}:`,
        ];
        if (prLinks.length > 0) {
          lines.push(...prLinks);
        } else {
          lines.push("(PR URL pending)");
        }
        lines.push("", `Classification: ${payload.classification}`);
        return lines.join("\n");
      }

      case "pr_updated": {
        const updateFileCount = this.countFiles(payload);
        const updateFileSuffix = updateFileCount > 0 ? ` (${updateFileCount} file${updateFileCount !== 1 ? "s" : ""} updated)` : "";
        return [
          "**[Ticket-to-PR Agent] PR Updated**",
          "",
          `Additional changes pushed to: ${payload.prUrl ?? "(PR URL pending)"}${updateFileSuffix}`,
          "",
          `Classification: ${payload.classification}`,
        ].join("\n");
      }

      case "needs_input":
        return [
          "**[Ticket-to-PR Agent] Question**",
          "",
          payload.agentQuestion ?? "The agent needs additional information to proceed.",
          "",
          "Please reply to this ticket with your answer.",
        ].join("\n");

      case "failed":
        return [
          "**[Ticket-to-PR Agent] Processing Failed**",
          "",
          `The agent was unable to resolve this ticket automatically.`,
          `Reason: ${payload.failureReason ?? "Unknown error"}`,
          "",
          "This ticket requires manual attention.",
        ].join("\n");

      case "needs_human":
        return [
          "**[Ticket-to-PR Agent] Needs Human Review**",
          "",
          "The agent could not confidently resolve this ticket.",
          "Please review and address manually.",
        ].join("\n");

      default:
        return `[Ticket-to-PR Agent] Status: ${payload.type}`;
    }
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

  private collectPrLinks(payload: OutputPayload): string[] {
    if (payload.prUrls && Object.keys(payload.prUrls).length > 0) {
      return Object.entries(payload.prUrls).map(
        ([repo, url]) => `${repo}: ${url}`,
      );
    }
    if (payload.prUrl) {
      return [payload.prUrl];
    }
    return [];
  }
}
