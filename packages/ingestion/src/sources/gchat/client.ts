import { readFileSync } from "node:fs";
import { GoogleAuth } from "google-auth-library";
import type { Config } from "../../config.js";
import type { ThreadMessage } from "../types.js";
import { logger } from "../../shared/logger.js";

const CHAT_API_BASE = "https://chat.googleapis.com/v1";

interface GChatApiMessage {
  name?: string;
  text?: string;
  sender?: {
    name?: string;
    displayName?: string;
    type?: string;
  };
  createTime?: string;
  attachment?: Array<{
    name?: string;
    contentName?: string;
    contentType?: string;
    downloadUri?: string;
    thumbnailUri?: string;
  }>;
}

interface GChatListMessagesResponse {
  messages?: GChatApiMessage[];
  nextPageToken?: string;
}

export interface GChatThreadMessage extends ThreadMessage {
  attachments?: Array<{
    name?: string;
    contentName?: string;
    contentType?: string;
    downloadUri?: string;
  }>;
}

export class GChatClient {
  private auth: GoogleAuth | null = null;

  constructor(private config: Config) {
    if (config.GCHAT_SERVICE_ACCOUNT_KEY_PATH) {
      this.auth = new GoogleAuth({
        keyFile: config.GCHAT_SERVICE_ACCOUNT_KEY_PATH,
        scopes: [
          "https://www.googleapis.com/auth/chat.bot",
          "https://www.googleapis.com/auth/chat.app.messages.readonly",
        ],
      });
    }
  }

  async postThreadReply(
    spaceName: string,
    threadName: string,
    text: string,
  ): Promise<void> {
    const token = await this.getAccessToken();
    if (!token) {
      logger.warn("No GChat access token available, skipping reply");
      return;
    }

    const url = `${CHAT_API_BASE}/${spaceName}/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        thread: { name: threadName },
      }),
    });

    if (!response.ok) {
      logger.error(
        { spaceName, threadName, status: response.status },
        "Failed to post GChat reply",
      );
      throw new Error(
        `GChat API error: ${response.status} ${response.statusText}`,
      );
    }
  }

  async fetchThreadMessages(
    spaceName: string,
    threadName: string,
  ): Promise<GChatThreadMessage[]> {
    const token = await this.getAccessToken();
    if (!token) {
      logger.warn("No GChat auth configured, skipping thread fetch");
      return [];
    }

    const filter = `thread.name="${threadName}"`;
    const url = `${CHAT_API_BASE}/${spaceName}/messages?filter=${encodeURIComponent(filter)}`;

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(
        `GChat API error: ${response.status} ${response.statusText}`,
      );
    }

    const data = (await response.json()) as GChatListMessagesResponse;

    if (data.nextPageToken) {
      logger.warn(
        { spaceName, threadName },
        "Thread has more messages than returned — pagination not yet implemented",
      );
    }

    const messages = data.messages ?? [];

    return messages
      .sort((a, b) => {
        const timeA = a.createTime ?? "";
        const timeB = b.createTime ?? "";
        return timeA.localeCompare(timeB);
      })
      .map((msg) => ({
        author: msg.sender?.displayName ?? msg.sender?.name ?? "unknown",
        body: msg.text ?? "",
        timestamp: msg.createTime ?? new Date().toISOString(),
        isAgent: msg.sender?.type === "BOT",
        attachments: msg.attachment?.map((att) => ({
          name: att.name,
          contentName: att.contentName,
          contentType: att.contentType,
          downloadUri: att.downloadUri,
        })),
      }));
  }

  async downloadAttachment(attachmentUrl: string): Promise<Buffer> {
    const token = await this.getAccessToken();
    if (!token) {
      throw new Error("No GChat auth configured, cannot download attachment");
    }

    const response = await fetch(attachmentUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to download attachment: ${response.status} ${response.statusText}`,
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  private async getAccessToken(): Promise<string | null> {
    if (!this.auth) return null;

    const client = await this.auth.getClient();
    const tokenResponse = await client.getAccessToken();
    return tokenResponse?.token ?? null;
  }
}
