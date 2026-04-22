import type { ThreadMessage } from "../types.js";
import { logger } from "../../shared/logger.js";
import { stripBotMention } from "./mapper.js";

const SLACK_API_BASE = "https://slack.com/api";

interface SlackFile {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  url_private?: string;
  url_private_download?: string;
  permalink?: string;
}

interface SlackMessage {
  ts?: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  files?: SlackFile[];
}

interface SlackConversationsRepliesResponse {
  ok: boolean;
  messages?: SlackMessage[];
  error?: string;
  has_more?: boolean;
  response_metadata?: {
    next_cursor?: string;
  };
}

interface SlackAuthTestResponse {
  ok: boolean;
  user_id?: string;
  team?: string;
  team_id?: string;
  error?: string;
}

interface SlackChannelAccessResponse {
  ok: boolean;
  error?: string;
}

interface SlackJoinChannelResponse {
  ok: boolean;
  error?: string;
  already_in_channel?: boolean;
}

interface SlackUserInfoResponse {
  ok: boolean;
  user?: {
    real_name?: string;
    name?: string;
  };
  error?: string;
}

export interface SlackThreadMessage extends ThreadMessage {
  attachments?: Array<{
    name?: string;
    contentName?: string;
    contentType?: string;
    downloadUrl?: string;
    permalink?: string;
  }>;
}

export class SlackClient {
  private userNameCache = new Map<string, string>();

  constructor(private botToken: string) {}

  private formatApiError(error: string | undefined, channel?: string): string {
    if (error === "not_in_channel") {
      const target = channel ? `channel ${channel}` : "the channel";
      return `Slack bot is not a member of ${target}. Invite the app to the channel and retry.`;
    }

    if (error === "missing_scope") {
      return "Slack app permissions are missing required scopes. Reinstall the app with the latest manifest and retry.";
    }

    return `Slack API error: ${error ?? "unknown_error"}`;
  }

  private async ensureJoinedChannel(channel: string): Promise<boolean> {
    const response = await fetch(`${SLACK_API_BASE}/conversations.join`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel }),
    });

    if (!response.ok) {
      logger.warn({ channel, status: response.status }, "Slack channel join request failed");
      return false;
    }

    const data = (await response.json()) as SlackJoinChannelResponse;
    if (data.ok || data.already_in_channel) {
      logger.info({ channel }, "Slack bot joined channel before retrying");
      return true;
    }

    logger.warn({ channel, error: data.error }, "Slack bot could not auto-join channel");
    return false;
  }

  /**
   * Post a message to a Slack channel, optionally in a thread.
   */
  async postMessage(
    channel: string,
    text: string,
    threadTs?: string,
  ): Promise<void> {
    const body: Record<string, string> = { channel, text };
    if (threadTs) body.thread_ts = threadTs;

    const response = await fetch(`${SLACK_API_BASE}/chat.postMessage`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(
        `Slack API HTTP error: ${response.status} ${response.statusText}`,
      );
    }

    const data = (await response.json()) as { ok: boolean; error?: string };
    if (!data.ok) {
      if (data.error === "not_in_channel" && await this.ensureJoinedChannel(channel)) {
        return this.postMessage(channel, text, threadTs);
      }
      logger.error({ channel, error: data.error }, "Failed to post Slack message");
      throw new Error(this.formatApiError(data.error, channel));
    }
  }

  /**
   * Fetch all replies in a thread.
   */
  async fetchThreadReplies(
    channel: string,
    threadTs: string,
  ): Promise<SlackThreadMessage[]> {
    const messages: SlackMessage[] = [];
    let cursor: string | undefined;

    do {
      const params = new URLSearchParams({
        channel,
        ts: threadTs,
        limit: "100",
      });
      if (cursor) {
        params.set("cursor", cursor);
      }

      const response = await fetch(
        `${SLACK_API_BASE}/conversations.replies?${params.toString()}`,
        {
          headers: { Authorization: `Bearer ${this.botToken}` },
        },
      );

      if (!response.ok) {
        throw new Error(
          `Slack API HTTP error: ${response.status} ${response.statusText}`,
        );
      }

      const data = (await response.json()) as SlackConversationsRepliesResponse;
      if (!data.ok) {
        if (data.error === "not_in_channel" && await this.ensureJoinedChannel(channel)) {
          const retryResponse = await fetch(
            `${SLACK_API_BASE}/conversations.replies?${params.toString()}`,
            {
              headers: { Authorization: `Bearer ${this.botToken}` },
            },
          );

          if (!retryResponse.ok) {
            throw new Error(
              `Slack API HTTP error: ${retryResponse.status} ${retryResponse.statusText}`,
            );
          }

          const retryData = (await retryResponse.json()) as SlackConversationsRepliesResponse;
          if (!retryData.ok) {
            throw new Error(this.formatApiError(retryData.error, channel));
          }

          messages.push(...(retryData.messages ?? []));
          cursor = retryData.response_metadata?.next_cursor || undefined;
          continue;
        }
        throw new Error(this.formatApiError(data.error, channel));
      }

      messages.push(...(data.messages ?? []));
      cursor = data.response_metadata?.next_cursor || undefined;
    } while (cursor);

    return messages
      .sort((a, b) => {
        const tsA = a.ts ?? "0";
        const tsB = b.ts ?? "0";
        return parseFloat(tsA) - parseFloat(tsB);
      })
      .map((msg) => ({
        author: msg.user ?? "unknown",
        body: stripBotMention(msg.text ?? ""),
        timestamp: msg.ts
          ? new Date(parseFloat(msg.ts) * 1000).toISOString()
          : new Date().toISOString(),
        isAgent: !!msg.bot_id || msg.subtype === "bot_message",
        attachments: (msg.files ?? []).map((file) => ({
          name: file.id ?? file.name ?? file.title,
          contentName: file.title ?? file.name,
          contentType: file.mimetype,
          downloadUrl: file.url_private_download ?? file.url_private,
          permalink: file.permalink,
        })),
      }));
  }

  async downloadAttachment(downloadUrl: string): Promise<Buffer> {
    const response = await fetch(downloadUrl, {
      headers: { Authorization: `Bearer ${this.botToken}` },
    });

    if (!response.ok) {
      throw new Error(
        `Slack file download error: ${response.status} ${response.statusText}`,
      );
    }

    return Buffer.from(await response.arrayBuffer());
  }

  /**
   * Resolve a Slack user ID to a display name. Caches results in-memory.
   */
  async resolveUserName(userId: string): Promise<string> {
    const cached = this.userNameCache.get(userId);
    if (cached) return cached;

    try {
      const params = new URLSearchParams({ user: userId });
      const response = await fetch(
        `${SLACK_API_BASE}/users.info?${params.toString()}`,
        {
          headers: { Authorization: `Bearer ${this.botToken}` },
        },
      );

      if (!response.ok) {
        return userId;
      }

      const data = (await response.json()) as SlackUserInfoResponse;
      if (!data.ok || !data.user) {
        return userId;
      }

      const name = data.user.real_name ?? data.user.name ?? userId;
      this.userNameCache.set(userId, name);
      return name;
    } catch (err) {
      logger.warn({ userId, error: err }, "Failed to resolve Slack user name");
      return userId;
    }
  }

  /**
   * Verify the bot token by calling auth.test.
   * Returns the team name on success.
   */
  async authTest(): Promise<{ ok: boolean; team?: string; teamId?: string; error?: string }> {
    const response = await fetch(`${SLACK_API_BASE}/auth.test`, {
      headers: { Authorization: `Bearer ${this.botToken}` },
    });

    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }

    const data = (await response.json()) as SlackAuthTestResponse;
    return { ok: data.ok, team: data.team, teamId: data.team_id, error: data.error };
  }

  async checkChannelAccess(): Promise<{ ok: boolean; error?: string }> {
    const response = await fetch(
      `${SLACK_API_BASE}/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=1`,
      {
        headers: { Authorization: `Bearer ${this.botToken}` },
      },
    );

    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }

    const data = (await response.json()) as SlackChannelAccessResponse;
    return { ok: data.ok, error: data.error };
  }
}
