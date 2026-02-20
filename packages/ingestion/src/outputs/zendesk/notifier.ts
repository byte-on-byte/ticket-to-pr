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
        return [
          "**[Ticket-to-PR Agent] Config Issue Resolved**",
          "",
          payload.configResolution ?? "Resolution details not available.",
          "",
          `Classification: ${payload.classification}`,
        ].join("\n");

      case "pr_created":
        return [
          "**[Ticket-to-PR Agent] PR Created**",
          "",
          `A pull request has been created to address this ticket:`,
          payload.prUrl ?? "(PR URL pending)",
          "",
          `Files changed: ${payload.filesChanged?.length ?? 0}`,
          `Classification: ${payload.classification}`,
        ].join("\n");

      case "pr_updated":
        return [
          "**[Ticket-to-PR Agent] PR Updated**",
          "",
          `Additional changes pushed to: ${payload.prUrl ?? "(PR URL pending)"}`,
          "",
          `Classification: ${payload.classification}`,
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
}
