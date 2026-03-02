import { readFileSync } from "node:fs";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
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
  // Service account auth — used for posting replies (chat.bot scope)
  private botAuth: GoogleAuth | null = null;

  // OAuth2 user auth — used for reading messages (chat.messages.readonly scope)
  private userAuth: OAuth2Client | null = null;

  constructor(private config: Config) {
    if (config.GCHAT_SERVICE_ACCOUNT_KEY_PATH) {
      this.botAuth = new GoogleAuth({
        keyFile: config.GCHAT_SERVICE_ACCOUNT_KEY_PATH,
        scopes: ["https://www.googleapis.com/auth/chat.bot"],
      });
    }

    if (
      config.GCHAT_OAUTH_CLIENT_ID &&
      config.GCHAT_OAUTH_CLIENT_SECRET &&
      config.GCHAT_OAUTH_REFRESH_TOKEN
    ) {
      this.userAuth = new OAuth2Client(
        config.GCHAT_OAUTH_CLIENT_ID,
        config.GCHAT_OAUTH_CLIENT_SECRET,
      );
      this.userAuth.setCredentials({
        refresh_token: config.GCHAT_OAUTH_REFRESH_TOKEN,
      });
    }
  }

  /**
   * Create a GChatClient from explicit credential values (e.g. from DB).
   * Accepts the service account key JSON content directly (not a file path),
   * and/or OAuth client credentials.
   */
  static fromCredentials(creds: {
    serviceAccountKey?: string;
    oauthClientId?: string;
    oauthClientSecret?: string;
    oauthRefreshToken?: string;
  }): GChatClient {
    const client = Object.create(GChatClient.prototype) as GChatClient;
    client.botAuth = null;
    client.userAuth = null;

    if (creds.serviceAccountKey) {
      try {
        const keyData = JSON.parse(creds.serviceAccountKey);
        client.botAuth = new GoogleAuth({
          credentials: keyData,
          scopes: ["https://www.googleapis.com/auth/chat.bot"],
        });
      } catch {
        // If it's a file path rather than JSON content, use keyFile
        client.botAuth = new GoogleAuth({
          keyFile: creds.serviceAccountKey,
          scopes: ["https://www.googleapis.com/auth/chat.bot"],
        });
      }
    }

    if (creds.oauthClientId && creds.oauthClientSecret && creds.oauthRefreshToken) {
      client.userAuth = new OAuth2Client(
        creds.oauthClientId,
        creds.oauthClientSecret,
      );
      client.userAuth.setCredentials({
        refresh_token: creds.oauthRefreshToken,
      });
    }

    return client;
  }

  async postThreadReply(
    spaceName: string,
    threadName: string,
    text: string,
  ): Promise<void> {
    const token = await this.getBotToken();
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
    // Prefer user OAuth (doesn't require Developer Preview), fall back to bot auth
    const token = await this.getUserToken() ?? await this.getBotToken();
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

  async downloadAttachment(attachmentName: string): Promise<Buffer> {
    // Two-step download using the bot token (chat.bot scope):
    // - attachments.get requires chat.bot scope
    // - media.download supports chat.bot scope
    // The user OAuth token (chat.messages.readonly) cannot access these endpoints.
    const token = await this.getBotToken() ?? await this.getUserToken();
    if (!token) {
      throw new Error("No GChat auth configured, cannot download attachment");
    }

    // Step 1: Get attachment metadata
    const metadataUrl = `${CHAT_API_BASE}/${attachmentName}`;
    const metadataRes = await fetch(metadataUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!metadataRes.ok) {
      throw new Error(
        `Failed to get attachment metadata: ${metadataRes.status} ${metadataRes.statusText}`,
      );
    }

    const metadata = (await metadataRes.json()) as {
      attachmentDataRef?: { resourceName?: string };
    };
    const resourceName = metadata.attachmentDataRef?.resourceName;
    if (!resourceName) {
      throw new Error("Attachment metadata missing resourceName for download");
    }

    // Step 2: Download via Media API
    const downloadUrl = `${CHAT_API_BASE}/media/${resourceName}?alt=media`;
    const downloadRes = await fetch(downloadUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!downloadRes.ok) {
      throw new Error(
        `Failed to download attachment: ${downloadRes.status} ${downloadRes.statusText}`,
      );
    }

    const arrayBuffer = await downloadRes.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  private async getBotToken(): Promise<string | null> {
    if (!this.botAuth) return null;

    const client = await this.botAuth.getClient();
    const tokenResponse = await client.getAccessToken();
    return tokenResponse?.token ?? null;
  }

  private async getUserToken(): Promise<string | null> {
    if (!this.userAuth) return null;

    try {
      const tokenResponse = await this.userAuth.getAccessToken();
      return tokenResponse.token ?? null;
    } catch (err) {
      logger.warn({ error: err }, "Failed to get user OAuth token, falling back to bot auth");
      return null;
    }
  }
}
