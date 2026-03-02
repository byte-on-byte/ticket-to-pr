import type { ThreadMessage } from "../types.js";
import type { Config } from "../../config.js";
import { logger } from "../../shared/logger.js";

export class ZendeskClient {
  private baseUrl: string;
  private authHeader: string;

  constructor(config: Config) {
    this.baseUrl = `https://${config.ZENDESK_SUBDOMAIN}.zendesk.com/api/v2`;
    this.authHeader = Buffer.from(
      `${config.ZENDESK_EMAIL}/token:${config.ZENDESK_API_TOKEN}`,
    ).toString("base64");
  }

  /**
   * Create a ZendeskClient from explicit credential values (e.g. from DB).
   */
  static fromCredentials(subdomain: string, email: string, apiToken: string): ZendeskClient {
    const client = Object.create(ZendeskClient.prototype) as ZendeskClient;
    client.baseUrl = `https://${subdomain}.zendesk.com/api/v2`;
    client.authHeader = Buffer.from(
      `${email}/token:${apiToken}`,
    ).toString("base64");
    return client;
  }

  async fetchTicketComments(ticketId: string): Promise<ThreadMessage[]> {
    const response = await fetch(
      `${this.baseUrl}/tickets/${ticketId}/comments.json`,
      {
        headers: {
          Authorization: `Basic ${this.authHeader}`,
          "Content-Type": "application/json",
        },
      },
    );

    if (!response.ok) {
      throw new Error(
        `Zendesk API error: ${response.status} ${response.statusText}`,
      );
    }

    const data = (await response.json()) as {
      comments: Array<{
        author_id: number;
        body: string;
        created_at: string;
        public: boolean;
      }>;
    };

    return data.comments.map((comment) => ({
      author: String(comment.author_id),
      body: comment.body,
      timestamp: comment.created_at,
      isAgent: !comment.public,
    }));
  }

  async postInternalNote(ticketId: string, body: string): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/tickets/${ticketId}.json`,
      {
        method: "PUT",
        headers: {
          Authorization: `Basic ${this.authHeader}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ticket: {
            comment: {
              body,
              public: false,
            },
          },
        }),
      },
    );

    if (!response.ok) {
      logger.error(
        { ticketId, status: response.status },
        "Failed to post Zendesk internal note",
      );
      throw new Error(
        `Zendesk API error: ${response.status} ${response.statusText}`,
      );
    }
  }

}
