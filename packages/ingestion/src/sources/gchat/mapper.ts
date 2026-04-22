import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { NormalizedTicket } from "../types.js";

const senderSchema = z.object({
  name: z.string().optional(),
  displayName: z.string().optional(),
  email: z.string().optional(),
  type: z.string().optional(),
});

const spaceSchema = z.object({
  name: z.string().optional(),
  displayName: z.string().optional(),
  type: z.string().optional(),
});

const messageSchema = z.object({
  name: z.string().optional(),
  text: z.string().optional(),
  argumentText: z.string().optional(),
  sender: senderSchema.optional(),
  createTime: z.string().optional(),
  thread: z.object({ name: z.string().optional() }).optional(),
  space: spaceSchema.optional(),
});

// New format: Google Chat sends events with chat.messagePayload / chat.addedToSpacePayload etc.
export const gchatEventSchema = z.object({
  // New format fields
  chat: z
    .object({
      user: senderSchema.optional(),
      eventTime: z.string().optional(),
      messagePayload: z
        .object({
          space: spaceSchema.optional(),
          message: messageSchema.optional(),
        })
        .optional(),
      addedToSpacePayload: z.object({}).passthrough().optional(),
    })
    .optional(),

  // Legacy format fields (type at top level)
  type: z.string().optional(),
  eventTime: z.string().optional(),
  message: messageSchema.optional(),
  space: spaceSchema.optional(),
});

export type GChatEvent = z.infer<typeof gchatEventSchema>;

/**
 * Detects whether this is a MESSAGE event (vs ADDED_TO_SPACE, etc).
 * Handles both legacy format (top-level `type`) and new format (nested `chat`).
 */
function getEventType(event: GChatEvent): string {
  // Legacy format
  if (event.type) return event.type;

  // New format: determine type from which payload field is present
  if (event.chat?.messagePayload) return "MESSAGE";
  if (event.chat?.addedToSpacePayload) return "ADDED_TO_SPACE";

  return "UNKNOWN";
}

/** Extract the message object from either format. */
function getMessage(event: GChatEvent) {
  return event.chat?.messagePayload?.message ?? event.message;
}

/** Extract the space from either format. */
function getSpace(event: GChatEvent) {
  return (
    event.chat?.messagePayload?.space ??
    event.chat?.messagePayload?.message?.space ??
    event.message?.space ??
    event.space
  );
}

/** Extract event time from either format. */
function getEventTime(event: GChatEvent) {
  return event.chat?.eventTime ?? event.eventTime;
}

export function mapGChatToNormalized(
  event: GChatEvent,
  tenantId: string,
): NormalizedTicket | null {
  const eventType = getEventType(event);

  if (eventType !== "MESSAGE") {
    return null;
  }

  const message = getMessage(event);
  if (!message) return null;
  if (message.sender?.type === "BOT") return null;

  // Prefer argumentText (bot mention stripped) over full text
  const text = message.argumentText?.trim() || message.text || "";
  if (!text) return null;

  const space = getSpace(event);
  const eventTime = getEventTime(event);
  const lines = text.split("\n");
  const title = lines[0].substring(0, 200);
  const description = text;

  return {
    id: randomUUID(),
    tenantId,
    source: "gchat",
    externalId: message.name ?? randomUUID(),
    title,
    description,
    thread: [
      {
        author: message.sender?.displayName ?? message.sender?.name ?? "unknown",
        body: text,
        timestamp:
          message.createTime ?? eventTime ?? new Date().toISOString(),
      },
    ],
    tags: [],
    threadId: message.thread?.name ?? undefined,
    replyMetadata: {
      gchat_space: space?.name,
      gchat_thread: message.thread?.name,
      gchat_sender_email: message.sender?.email,
    },
    createdAt:
      message.createTime ?? eventTime ?? new Date().toISOString(),
    rawPayload: event as unknown as Record<string, unknown>,
  };
}

export function isAddedToSpace(event: GChatEvent): boolean {
  return getEventType(event) === "ADDED_TO_SPACE";
}
