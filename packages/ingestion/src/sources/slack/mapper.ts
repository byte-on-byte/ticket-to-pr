import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { NormalizedTicket } from "../types.js";

/** Slack sends a `url_verification` challenge when Event Subscriptions are first enabled. */
export const slackUrlVerificationSchema = z.object({
  type: z.literal("url_verification"),
  token: z.string().optional(),
  challenge: z.string(),
});

/** Slack `event_callback` envelope — wraps the actual event. */
export const slackEventEnvelopeSchema = z.object({
  type: z.literal("event_callback"),
  token: z.string().optional(),
  team_id: z.string(),
  event: z.object({
    type: z.string(),
    channel: z.string(),
    ts: z.string(),
    text: z.string().optional(),
    thread_ts: z.string().optional(),
    user: z.string().optional(),
    bot_id: z.string().optional(),
    subtype: z.string().optional(),
    message: z.object({
      type: z.string().optional(),
      channel: z.string().optional(),
      ts: z.string().optional(),
      text: z.string().optional(),
      thread_ts: z.string().optional(),
      user: z.string().optional(),
      bot_id: z.string().optional(),
      subtype: z.string().optional(),
    }).optional(),
  }),
});

export type SlackUrlVerification = z.infer<typeof slackUrlVerificationSchema>;
export type SlackEventEnvelope = z.infer<typeof slackEventEnvelopeSchema>;

type SlackEffectiveEvent = Pick<
  SlackEventEnvelope["event"],
  "type" | "channel" | "ts" | "text" | "thread_ts" | "user" | "bot_id" | "subtype"
>;

export function getSlackEffectiveEvent(
  envelope: SlackEventEnvelope,
): SlackEffectiveEvent {
  const event = envelope.event;
  const nested = event.message;

  return {
    type: event.type,
    channel: nested?.channel ?? event.channel,
    ts: nested?.ts ?? event.ts,
    text: event.text ?? nested?.text,
    thread_ts: event.thread_ts ?? nested?.thread_ts,
    user: event.user ?? nested?.user,
    bot_id: event.bot_id ?? nested?.bot_id,
    subtype: event.subtype ?? nested?.subtype,
  };
}

export function slackTextHasBotMention(text: string): boolean {
  return /^<@[A-Z0-9]+>(?:\s|$)/i.test(text.trim());
}

export function isSlackThreadReply(
  event: Pick<SlackEventEnvelope["event"], "thread_ts" | "ts">,
): boolean {
  return Boolean(event.thread_ts && event.thread_ts !== event.ts);
}

export function shouldProcessSlackEvent(
  envelope: SlackEventEnvelope,
  options: {
    trackedThreadExists?: boolean;
  } = {},
): boolean {
  const event = getSlackEffectiveEvent(envelope);
  const rawText = event.text ?? "";

  if (event.bot_id || event.subtype === "bot_message" || !rawText.trim()) {
    return false;
  }

  if (event.type === "app_mention") {
    return true;
  }

  if (event.type !== "message") {
    return false;
  }

  if (slackTextHasBotMention(rawText)) {
    return true;
  }

  if (isSlackThreadReply(event) && options.trackedThreadExists) {
    return true;
  }

  return false;
}

/**
 * Type guard: is this a url_verification challenge?
 */
export function isUrlVerification(
  body: unknown,
): body is SlackUrlVerification {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as Record<string, unknown>).type === "url_verification"
  );
}

/**
 * Strips the `<@UBOTID>` mention prefix from message text.
 * Slack wraps bot mentions as `<@U12345>`.
 */
export function stripBotMention(text: string): string {
  return text.replace(/^<@[A-Z0-9]+>\s*/i, "").trim();
}

/**
 * Convert a Slack event envelope to a NormalizedTicket.
 * Returns null for bot messages (to prevent loops).
 */
export function mapSlackToNormalized(
  envelope: SlackEventEnvelope,
  tenantId: string,
  userName?: string,
): NormalizedTicket | null {
  const event = getSlackEffectiveEvent(envelope);

  // Ignore bot messages to prevent loops
  if (event.bot_id || event.subtype === "bot_message") {
    return null;
  }

  const rawText = event.text ?? "";
  if (!rawText) return null;

  const text = stripBotMention(rawText);
  if (!text) return null;

  const lines = text.split("\n");
  const title = lines[0].substring(0, 200);

  // externalId: unique per message
  const externalId = `${event.channel}:${event.ts}`;

  // threadId: groups messages in the same thread
  const threadTs = event.thread_ts ?? event.ts;
  const threadId = `${event.channel}:${threadTs}`;

  // Convert Slack Unix timestamp to ISO
  const createdAt = new Date(parseFloat(event.ts) * 1000).toISOString();

  return {
    id: randomUUID(),
    tenantId,
    source: "slack",
    externalId,
    title,
    description: text,
    thread: [
      {
        author: userName ?? event.user ?? "unknown",
        body: text,
        timestamp: createdAt,
      },
    ],
    tags: [],
    threadId,
    replyMetadata: {
      slack_channel: event.channel,
      slack_thread_ts: threadTs,
      slack_team: envelope.team_id,
    },
    createdAt,
    rawPayload: envelope as unknown as Record<string, unknown>,
  };
}
