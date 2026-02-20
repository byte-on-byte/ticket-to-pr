import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { TicketSource, ThreadMessage } from "../types.js";
import type { Config } from "../../config.js";
import { tickets, tenants } from "../../db/schema.js";
import { enqueueTicket } from "../../queue/producer.js";
import { logger } from "../../shared/logger.js";
import { WebhookVerificationError } from "../../shared/errors.js";
import { zendeskWebhookSchema, mapZendeskToNormalized } from "./mapper.js";
import { ZendeskClient } from "./client.js";
import { detectFollowUp } from "../../services/follow-up-detector.js";

export class ZendeskSource implements TicketSource {
  readonly sourceType = "zendesk" as const;
  private client: ZendeskClient;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
    private queue: Queue,
  ) {
    this.client = new ZendeskClient(config);
  }

  registerRoutes(app: FastifyInstance): void {
    app.post("/webhooks/zendesk", async (request, reply) => {
      // Verify HMAC signature
      const signature = request.headers["x-zendesk-webhook-signature"] as
        | string
        | undefined;
      const timestamp = request.headers[
        "x-zendesk-webhook-signature-timestamp"
      ] as string | undefined;

      if (!signature || !timestamp) {
        throw new WebhookVerificationError("Missing signature headers");
      }

      const rawBody =
        typeof request.body === "string"
          ? request.body
          : JSON.stringify(request.body);

      if (!this.verifySignature(signature, timestamp, rawBody)) {
        throw new WebhookVerificationError("Invalid webhook signature");
      }

      // Parse and validate payload
      const parsed = zendeskWebhookSchema.safeParse(request.body);
      if (!parsed.success) {
        logger.warn(
          { errors: parsed.error.issues },
          "Invalid Zendesk webhook payload",
        );
        return reply.status(400).send({ error: "Invalid payload" });
      }

      // Normalize
      const tenantId =
        parsed.data.account?.subdomain ?? this.config.ZENDESK_SUBDOMAIN ?? "default";
      const normalized = mapZendeskToNormalized(parsed.data, tenantId);

      // Fetch thread comments
      try {
        normalized.thread = await this.client.fetchTicketComments(
          normalized.externalId,
        );
      } catch (err) {
        logger.warn(
          { externalId: normalized.externalId, error: err },
          "Failed to fetch ticket comments, continuing without thread",
        );
      }

      // Ensure tenant exists
      await this.db
        .insert(tenants)
        .values({ tenantId: normalized.tenantId, status: "active" })
        .onConflictDoNothing();

      // Persist (include threadId)
      await this.db.insert(tickets).values({
        id: normalized.id,
        tenantId: normalized.tenantId,
        source: normalized.source,
        externalId: normalized.externalId,
        title: normalized.title,
        description: normalized.description,
        tags: normalized.tags,
        threadId: normalized.threadId,
        replyMetadata: normalized.replyMetadata,
      }).onConflictDoNothing();

      // Detect follow-up (if feature is enabled)
      const followUpContext = this.config.ENABLE_FOLLOW_UPS && normalized.threadId
        ? await detectFollowUp(this.db, normalized.tenantId, "zendesk", normalized.threadId)
        : null;

      // Enqueue
      await enqueueTicket(this.queue, normalized, followUpContext ?? undefined);

      return reply.status(200).send({ received: true });
    });
  }

  async fetchThread(externalId: string): Promise<ThreadMessage[]> {
    return this.client.fetchTicketComments(externalId);
  }

  private verifySignature(
    signature: string,
    timestamp: string,
    body: string,
  ): boolean {
    const secret = this.config.ZENDESK_WEBHOOK_SECRET!;
    const signBody = timestamp + body;
    const hmac = createHmac("sha256", secret).update(signBody).digest("base64");

    try {
      return timingSafeEqual(Buffer.from(signature), Buffer.from(hmac));
    } catch {
      return false;
    }
  }
}

export function verifyZendeskSignature(
  signature: string,
  timestamp: string,
  body: string,
  secret: string,
): boolean {
  const signBody = timestamp + body;
  const hmac = createHmac("sha256", secret).update(signBody).digest("base64");

  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(hmac));
  } catch {
    return false;
  }
}
