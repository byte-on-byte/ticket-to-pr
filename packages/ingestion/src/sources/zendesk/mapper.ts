import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { NormalizedTicket } from "../types.js";

export const zendeskWebhookSchema = z.object({
  ticket: z.object({
    id: z.coerce.string(),
    subject: z.string(),
    description: z.string(),
    tags: z
      .union([
        z.array(z.string()),
        z.string().transform((s) => (s.trim() ? s.trim().split(/\s+/) : [])),
      ])
      .default([]),
    status: z.string().optional(),
    priority: z.string().optional(),
    group: z
      .object({
        name: z.string().optional(),
      })
      .optional(),
    requester: z
      .object({
        name: z.string().optional(),
        email: z.string().optional(),
      })
      .optional(),
    created_at: z.string(),
  }),
  account: z
    .object({
      subdomain: z.string().optional(),
    })
    .optional(),
});

export type ZendeskWebhookPayload = z.infer<typeof zendeskWebhookSchema>;

export function mapZendeskToNormalized(
  payload: ZendeskWebhookPayload,
  tenantId: string,
): NormalizedTicket {
  const { ticket } = payload;

  return {
    id: randomUUID(),
    tenantId,
    source: "zendesk",
    externalId: `${ticket.id}:${Date.now()}`,
    title: ticket.subject,
    description: ticket.description,
    thread: [],
    tags: ticket.tags,
    threadId: ticket.id,
    replyMetadata: {
      zendesk_ticket_id: ticket.id,
      zendesk_group: ticket.group?.name,
      zendesk_requester_email: ticket.requester?.email,
    },
    createdAt: ticket.created_at,
    rawPayload: payload as unknown as Record<string, unknown>,
  };
}
