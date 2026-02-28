import type { ThreadMessage } from "../types.js";
import { logger } from "../../shared/logger.js";

const SLACK_API_BASE = "https://slack.com/api";

interface SlackMessage {
  ts?: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
}

interface SlackConversationsRepliesResponse {
  ok: boolean;
  messages?: SlackMessage[];
  error?: string;
}

interface SlackAuthTestResponse {
  ok: boolean;
  user_id?: string;
  team?: string;
  team_id?: string;
  error?: string;
}

interface SlackUserInfoResponse {
  ok: boolean;
  user?: {
    real_name?: string;
    name?: string;
  };
  error?: string;
}

export class SlackClient {
  private userNameCache = new Map<string, string>();

  constructor(private botToken: string) {}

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
      logger.error({ channel, error: data.error }, "Failed to post Slack message");
      throw new Error(`Slack API error: ${data.error}`);
    }
  }

  /**
   * Fetch all replies in a thread.
   */
  async fetchThreadReplies(
    channel: string,
    threadTs: string,
  ): Promise<ThreadMessage[]> {
    const params = new URLSearchParams({
      channel,
      ts: threadTs,
      limit: "100",
    });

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
      throw new Error(`Slack API error: ${data.error}`);
    }

    const messages = data.messages ?? [];

    return messages
      .sort((a, b) => {
        const tsA = a.ts ?? "0";
        const tsB = b.ts ?? "0";
        return parseFloat(tsA) - parseFloat(tsB);
      })
      .map((msg) => ({
        author: msg.user ?? "unknown",
        body: msg.text ?? "",
        timestamp: msg.ts
          ? new Date(parseFloat(msg.ts) * 1000).toISOString()
          : new Date().toISOString(),
        isAgent: !!msg.bot_id || msg.subtype === "bot_message",
      }));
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
}
