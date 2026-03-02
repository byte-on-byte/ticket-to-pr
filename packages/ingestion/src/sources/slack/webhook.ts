import { createHmac, timingSafeEqual } from "node:crypto";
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
import {
  slackEventEnvelopeSchema,
  slackUrlVerificationSchema,
  isUrlVerification,
  mapSlackToNormalized,
} from "./mapper.js";
import { SlackClient } from "./client.js";
import { detectFollowUp } from "../../services/follow-up-detector.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";

/**
 * Verify Slack request signature (HMAC-SHA256).
 * Format: v0=hmac_hex where signing_body = `v0:${timestamp}:${rawBody}`
 */
export function verifySlackSignature(
  signingSecret: string,
  timestamp: string,
  rawBody: string,
  signature: string,
): boolean {
  // Reject requests older than 5 minutes to prevent replay attacks
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp, 10)) > 300) {
    return false;
  }

  const sigBasestring = `v0:${timestamp}:${rawBody}`;
  const mySignature = `v0=${createHmac("sha256", signingSecret).update(sigBasestring).digest("hex")}`;

  try {
    return timingSafeEqual(
      Buffer.from(mySignature, "utf8"),
      Buffer.from(signature, "utf8"),
    );
  } catch {
    return false;
  }
}

export class SlackSource implements TicketSource {
  readonly sourceType = "slack" as const;
  private client: SlackClient | null;
  private credentialResolver: CredentialResolver | null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
    private queue: Queue,
    private tenantResolver: TenantResolver,
    credentialResolver?: CredentialResolver,
  ) {
    this.client = config.SLACK_BOT_TOKEN
      ? new SlackClient(config.SLACK_BOT_TOKEN)
      : null;
    this.credentialResolver = credentialResolver ?? null;
  }

  /**
   * Resolve the signing secret — from env var first, then from DB credentials.
   * Uses source_connections to map Slack team_id → tenant before looking up creds.
   */
  private async resolveSigningSecret(teamId?: string): Promise<string | null> {
    if (this.config.SLACK_SIGNING_SECRET) {
      return this.config.SLACK_SIGNING_SECRET;
    }
    if (!this.credentialResolver) return null;

    // Resolve the tenant for this Slack workspace via source_connections
    let tenantId = this.config.SLACK_TENANT_ID;
    if (!tenantId && teamId) {
      const { sourceConnections } = await import("../../db/schema.js");
      const [conn] = await this.db
        .select({ tenantId: sourceConnections.tenantId })
        .from(sourceConnections)
        .where(
          and(
            eq(sourceConnections.sourceType, "slack"),
            eq(sourceConnections.sourceIdentifier, teamId),
          ),
        )
        .limit(1);
      if (conn) tenantId = conn.tenantId;
    }

    if (!tenantId) {
      // Fall back to first active tenant
      const { tenants: tenantsTable } = await import("../../db/schema.js");
      const [first] = await this.db
        .select({ tenantId: tenantsTable.tenantId })
        .from(tenantsTable)
        .where(eq(tenantsTable.status, "active"))
        .limit(1);
      if (!first) return null;
      tenantId = first.tenantId;
    }

    const creds = await this.credentialResolver.resolve("slack", tenantId);
    return creds.signingSecret || null;
  }

  /**
   * Ensure we have a SlackClient — lazily create from DB credentials if needed.
   */
  private async ensureClient(tenantId?: string): Promise<SlackClient | null> {
    if (this.client) return this.client;
    if (!this.credentialResolver || !tenantId) return null;
    const creds = await this.credentialResolver.resolve("slack", tenantId);
    if (creds.botToken) {
      this.client = new SlackClient(creds.botToken);
      return this.client;
    }
    return null;
  }

  registerRoutes(app: FastifyInstance): void {
    app.post("/webhooks/slack", async (request, reply) => {
      const rawBody = (request as any).rawBody as string;

      // Handle url_verification challenge (no signature check needed per Slack docs)
      if (isUrlVerification(request.body)) {
        const parsed = slackUrlVerificationSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.status(400).send({ error: "Invalid challenge payload" });
        }
        return reply.status(200).send({ challenge: parsed.data.challenge });
      }

      // Verify HMAC-SHA256 signature — resolve secret from env or DB
      const signingSecret = await this.resolveSigningSecret();
      if (!signingSecret) {
        throw new WebhookVerificationError("Slack signing secret not configured");
      }

      const timestamp = request.headers["x-slack-request-timestamp"] as string | undefined;
      const signature = request.headers["x-slack-signature"] as string | undefined;

      if (!timestamp || !signature) {
        throw new WebhookVerificationError("Missing Slack signature headers");
      }

      if (!verifySlackSignature(signingSecret, timestamp, rawBody, signature)) {
        throw new WebhookVerificationError("Invalid Slack signature");
      }

      // Parse event envelope
      const parsed = slackEventEnvelopeSchema.safeParse(request.body);
      if (!parsed.success) {
        logger.warn(
          { errors: parsed.error.issues },
          "Invalid Slack event payload",
        );
        return reply.status(400).send({ error: "Invalid payload" });
      }

      const envelope = parsed.data;

      // Resolve tenant via TenantResolver using team_id
      const resolved = await this.tenantResolver.resolve("slack", envelope.team_id, {
        explicitTenantId: this.config.SLACK_TENANT_ID,
        metadata: { slack_team: envelope.team_id },
      });

      // Skip processing if the tenant has been deactivated
      if (resolved.tenantStatus === "inactive" || resolved.tenantStatus === "suspended") {
        logger.warn({ tenantId: resolved.tenantId }, "Tenant is inactive, skipping webhook");
        return reply.status(200).send({ ok: true, skipped: "tenant_inactive" });
      }

      // Ensure we have a Slack client for this tenant (lazy init from DB creds)
      const client = await this.ensureClient(resolved.tenantId);

      // Resolve user name
      let userName: string | undefined;
      if (client && envelope.event.user) {
        try {
          userName = await client.resolveUserName(envelope.event.user);
        } catch {
          // Fall back to user ID
        }
      }

      // Map to NormalizedTicket (returns null for bot messages)
      const normalized = mapSlackToNormalized(envelope, resolved.tenantId, userName);
      if (!normalized) {
        return reply.status(200).send();
      }

      // Fetch thread context
      const channel = normalized.replyMetadata?.slack_channel as string | undefined;
      const threadTs = normalized.replyMetadata?.slack_thread_ts as string | undefined;

      if (client && channel && threadTs) {
        try {
          const threadMessages = await client.fetchThreadReplies(channel, threadTs);

          if (threadMessages.length > 0) {
            logger.info(
              { channel, threadTs, count: threadMessages.length },
              "Fetched Slack thread messages",
            );

            // Replace thread with full context
            normalized.thread = threadMessages;

            // Use first message for title/description
            const firstMessage = threadMessages[0];
            const lines = firstMessage.body.split("\n");
            normalized.title = lines[0].substring(0, 200);
            normalized.description = firstMessage.body;
          }
        } catch (err) {
          logger.warn(
            { channel, threadTs, error: err },
            "Failed to fetch Slack thread messages, continuing with single message",
          );
        }
      }

      // Persist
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

      // Check for awaiting_input session (resume flow)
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
            "Enqueued agent.resume for awaiting_input Slack ticket",
          );
          return reply.status(200).send();
        }
      }

      // Detect follow-up
      const followUpContext = this.config.ENABLE_FOLLOW_UPS && normalized.threadId
        ? await detectFollowUp(this.db, normalized.tenantId, "slack", normalized.threadId)
        : null;

      // Enqueue
      await enqueueTicket(this.queue, normalized, followUpContext ?? undefined);

      return reply.status(200).send();
    });
  }

  async fetchThread(
    externalId: string,
    metadata?: Record<string, unknown>,
  ): Promise<ThreadMessage[]> {
    const channel = metadata?.slack_channel as string | undefined;
    const threadTs = metadata?.slack_thread_ts as string | undefined;

    if (!this.client || !channel || !threadTs) {
      logger.warn({ externalId }, "Missing Slack metadata or client for fetchThread");
      return [];
    }

    return this.client.fetchThreadReplies(channel, threadTs);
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
            eq(tickets.source, "slack"),
            eq(tickets.threadId, threadId),
            eq(tickets.status, "awaiting_input"),
          ),
        )
        .limit(1);

      if (!awaitingTicket) return null;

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
}
