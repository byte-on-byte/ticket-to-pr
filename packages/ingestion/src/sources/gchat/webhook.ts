import type { FastifyInstance } from "fastify";
import { Queue } from "bullmq";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq, and } from "drizzle-orm";
import type { TicketSource, ThreadMessage } from "../types.js";
import type { Config } from "../../config.js";
import { tickets, agentSessions, environmentConfigs } from "../../db/schema.js";
import { enqueueTicket } from "../../queue/producer.js";
import { logger } from "../../shared/logger.js";
import { WebhookVerificationError } from "../../shared/errors.js";
import { gchatEventSchema, mapGChatToNormalized, isAddedToSpace } from "./mapper.js";
import { GChatClient, type GChatThreadMessage } from "./client.js";
import { describeImage } from "./image-describer.js";
import { detectFollowUp } from "../../services/follow-up-detector.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";

export class GChatSource implements TicketSource {
  readonly sourceType = "gchat" as const;
  private client: GChatClient;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
    private queue: Queue,
    private tenantResolver: TenantResolver,
  ) {
    this.client = new GChatClient(config);
  }

  registerRoutes(app: FastifyInstance): void {
    app.post("/webhooks/gchat", async (request, reply) => {
      // Verify bearer token
      const authToken =
        (request.query as Record<string, string>)?.token ??
        this.extractBearerToken(request.headers.authorization);

      if (authToken !== this.config.GCHAT_WEBHOOK_TOKEN) {
        throw new WebhookVerificationError("Invalid GChat webhook token");
      }

      // Parse event
      const parsed = gchatEventSchema.safeParse(request.body);
      if (!parsed.success) {
        logger.warn(
          { errors: parsed.error.issues },
          "Invalid GChat event payload",
        );
        return reply.status(400).send({ error: "Invalid payload" });
      }

      const event = parsed.data;

      // Handle ADDED_TO_SPACE — just acknowledge
      if (isAddedToSpace(event)) {
        return reply
          .status(200)
          .send({ text: "Thanks for adding me! I'll process support tickets posted here." });
      }

      // Resolve tenant via TenantResolver
      const sourceIdentifier =
        event.chat?.messagePayload?.space?.name ??
        event.space?.name ??
        event.message?.space?.name ??
        "default";
      const resolved = await this.tenantResolver.resolve("gchat", sourceIdentifier, {
        explicitTenantId: this.config.GCHAT_TENANT_ID,
        metadata: { gchat_space: sourceIdentifier },
      });

      // Normalize (returns null for non-MESSAGE events)
      const normalized = mapGChatToNormalized(event, resolved.tenantId);

      if (!normalized) {
        return reply.status(200).send({ text: "" });
      }

      // Fetch full thread context
      const spaceName = normalized.replyMetadata?.gchat_space as string | undefined;
      const threadName = normalized.replyMetadata?.gchat_thread as string | undefined;

      if (spaceName && threadName) {
        try {
          const threadMessages = await this.client.fetchThreadMessages(spaceName, threadName);

          if (threadMessages.length > 0) {
            logger.info(
              { spaceName, threadName, count: threadMessages.length },
              "Fetched thread messages",
            );

            // Describe image attachments in each message
            const enrichedThread = await this.enrichWithImageDescriptions(threadMessages);

            // Replace thread with full context
            normalized.thread = enrichedThread;

            // Use first message for title/description (the actual problem, not the @mention)
            const firstMessage = enrichedThread[0];
            const lines = firstMessage.body.split("\n");
            normalized.title = lines[0].substring(0, 200);
            normalized.description = firstMessage.body;
          }
        } catch (err) {
          logger.warn(
            { spaceName, threadName, error: err },
            "Failed to fetch thread messages, continuing with single message",
          );
        }
      }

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

      // Check if this is a reply to an awaiting_input ticket (resume flow)
      if (normalized.threadId) {
        const awaitingSession = await this.checkAwaitingInput(normalized.tenantId, normalized.threadId);
        if (awaitingSession) {
          const resumeQueue = new Queue("agent.resume", {
            connection: { host: this.config.REDIS_HOST, port: this.config.REDIS_PORT },
          });
          await resumeQueue.add("resume", {
            sessionId: awaitingSession.sessionId,
            userAnswer: normalized.description,
            ticketId: awaitingSession.ticketId,
            tenantId: normalized.tenantId,
            agentBackend: awaitingSession.agentBackend,
            environmentBackend: awaitingSession.environmentBackend,
            environmentId: awaitingSession.environmentId,
            environmentConfig: awaitingSession.environmentConfig,
            replyMetadata: normalized.replyMetadata,
            targetRepos: awaitingSession.targetRepos,
            branchName: awaitingSession.branchName,
          });
          await resumeQueue.close();

          logger.info(
            { sessionId: awaitingSession.sessionId, threadId: normalized.threadId },
            "Enqueued agent.resume for awaiting_input ticket",
          );
          return reply.status(200).send({ text: "Got it! Let me continue working on that." });
        }
      }

      // Detect follow-up (if feature is enabled)
      const followUpContext = this.config.ENABLE_FOLLOW_UPS && normalized.threadId
        ? await detectFollowUp(this.db, normalized.tenantId, "gchat", normalized.threadId)
        : null;

      // Enqueue
      await enqueueTicket(this.queue, normalized, followUpContext ?? undefined);

      const responseText = followUpContext
        ? "Got it! I'm updating the existing PR."
        : "Got it! I'm looking into this ticket.";

      return reply
        .status(200)
        .send({ text: responseText });
    });
  }

  async fetchThread(
    externalId: string,
    metadata?: Record<string, unknown>,
  ): Promise<ThreadMessage[]> {
    const spaceName = metadata?.gchat_space as string | undefined;
    const threadName = metadata?.gchat_thread as string | undefined;

    if (!spaceName || !threadName) {
      logger.warn({ externalId }, "Missing space/thread metadata for fetchThread");
      return [];
    }

    return this.client.fetchThreadMessages(spaceName, threadName);
  }

  private async checkAwaitingInput(
    tenantId: string,
    threadId: string,
  ): Promise<{
    sessionId: string;
    ticketId: string;
    agentBackend: string;
    environmentBackend: string;
    environmentId: string;
    environmentConfig: Record<string, unknown>;
    targetRepos: string[];
    branchName: string;
  } | null> {
    try {
      const [awaitingTicket] = await this.db
        .select({ ticketId: tickets.id })
        .from(tickets)
        .where(
          and(
            eq(tickets.tenantId, tenantId),
            eq(tickets.source, "gchat"),
            eq(tickets.threadId, threadId),
            eq(tickets.status, "awaiting_input"),
          ),
        )
        .limit(1);

      if (!awaitingTicket) return null;

      // Join to environmentConfigs for real backend type and configuration
      const [session] = await this.db
        .select({
          sessionId: agentSessions.id,
          agentBackend: agentSessions.agentBackend,
          environmentId: agentSessions.environmentId,
          environmentConfigId: agentSessions.environmentConfigId,
          result: agentSessions.result,
          envBackend: environmentConfigs.backend,
          envConfig: environmentConfigs.config,
        })
        .from(agentSessions)
        .leftJoin(
          environmentConfigs,
          eq(agentSessions.environmentConfigId, environmentConfigs.id),
        )
        .where(
          and(
            eq(agentSessions.ticketId, awaitingTicket.ticketId),
            eq(agentSessions.status, "awaiting_input"),
          ),
        )
        .limit(1);

      if (!session) return null;

      // Extract resume data persisted by result-worker
      const resumeData = (session.result ?? {}) as Record<string, unknown>;

      return {
        sessionId: session.sessionId,
        ticketId: awaitingTicket.ticketId,
        agentBackend: session.agentBackend ?? "codex",
        environmentBackend: session.envBackend ?? "local",
        environmentId: session.environmentId ?? "",
        environmentConfig: (session.envConfig ?? {}) as Record<string, unknown>,
        targetRepos: (resumeData.targetRepos as string[]) ?? [],
        branchName: (resumeData.branchName as string) ?? "",
      };
    } catch (err) {
      logger.warn({ error: err, threadId }, "Failed to check awaiting_input status");
      return null;
    }
  }

  private async enrichWithImageDescriptions(
    messages: GChatThreadMessage[],
  ): Promise<ThreadMessage[]> {
    const enriched: ThreadMessage[] = [];

    for (const msg of messages) {
      let body = msg.body;

      if (msg.attachments?.length) {
        for (const att of msg.attachments) {
          const isImage = att.contentType?.startsWith("image/");
          if (!isImage || !att.name) continue;

          try {
            logger.info(
              { contentName: att.contentName, contentType: att.contentType },
              "Describing image attachment",
            );
            const imageBuffer = await this.client.downloadAttachment(att.name);
            const description = await describeImage(
              imageBuffer,
              att.contentType!,
              this.config,
            );
            body += `\n[Image: ${description}]`;
          } catch (err) {
            logger.warn(
              { contentName: att.contentName, error: err },
              "Failed to process image attachment",
            );
            body += "\n[Image attachment — description unavailable]";
          }
        }
      }

      enriched.push({
        author: msg.author,
        body,
        timestamp: msg.timestamp,
        isAgent: msg.isAgent,
      });
    }

    return enriched;
  }

  private extractBearerToken(header?: string): string | undefined {
    if (!header?.startsWith("Bearer ")) return undefined;
    return header.slice(7);
  }
}
