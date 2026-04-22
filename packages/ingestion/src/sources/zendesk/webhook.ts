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
import { zendeskWebhookSchema, mapZendeskToNormalized } from "./mapper.js";
import { ZendeskClient } from "./client.js";
import { detectFollowUp } from "../../services/follow-up-detector.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { resolveWebhookTenantId } from "../../services/tenant-context.js";
import { latestHumanReplyBody, sourceCreatedAtOrNow } from "../shared/thread-context.js";

export async function resolveZendeskWebhookCredentialsForRequest(
  config: Config,
  db: NodePgDatabase<any>,
  credentialResolver: CredentialResolver | null,
  options: {
    subdomain?: string;
  },
): Promise<{
  webhookToken: string | null;
  webhookSecret: string | null;
}> {
  if (!credentialResolver) {
    return {
      webhookToken: null,
      webhookSecret: config.ZENDESK_WEBHOOK_SECRET || null,
    };
  }

  const tenantId = await resolveWebhookTenantId(db, {
    explicitTenantId: config.ZENDESK_TENANT_ID,
    sourceType: "zendesk",
    sourceIdentifier: options.subdomain,
  });

  if (!tenantId) {
    return {
      webhookToken: null,
      webhookSecret: config.ZENDESK_WEBHOOK_SECRET || null,
    };
  }

  const creds = await credentialResolver.resolve("zendesk", tenantId);
  return {
    webhookToken: creds.webhookToken || null,
    webhookSecret: creds.webhookSecret || config.ZENDESK_WEBHOOK_SECRET || null,
  };
}

export class ZendeskSource implements TicketSource {
  readonly sourceType = "zendesk" as const;
  private client: ZendeskClient;
  private credentialResolver: CredentialResolver | null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
    private queue: Queue,
    private tenantResolver: TenantResolver,
    credentialResolver?: CredentialResolver,
  ) {
    this.client = new ZendeskClient(config);
    this.credentialResolver = credentialResolver ?? null;
  }

  /**
   * Resolve all Zendesk webhook credentials (token + signing secret).
   */
  private async resolveWebhookCredentials(
    subdomain?: string,
  ): Promise<{
    webhookToken: string | null;
    webhookSecret: string | null;
  }> {
    return resolveZendeskWebhookCredentialsForRequest(
      this.config,
      this.db,
      this.credentialResolver,
      { subdomain },
    );
  }

  /**
   * Resolve a ZendeskClient with auth — prefer DB credentials, fall back to env-var client.
   */
  private async ensureClient(tenantId: string): Promise<ZendeskClient> {
    if (!this.credentialResolver) return this.client;

    try {
      const creds = await this.credentialResolver.resolve("zendesk", tenantId);
      if (creds.subdomain && creds.email && creds.apiToken) {
        return ZendeskClient.fromCredentials(creds.subdomain, creds.email, creds.apiToken);
      }
    } catch (err) {
      logger.warn({ tenantId, error: err }, "Failed to resolve Zendesk credentials from DB");
    }

    return this.client;
  }

  registerRoutes(app: FastifyInstance): void {
    app.post("/webhooks/zendesk", async (request, reply) => {
      const subdomain =
        typeof request.body === "object" && request.body
          ? (request.body as { account?: { subdomain?: string } }).account?.subdomain
          : undefined;
      const { webhookToken, webhookSecret } = await this.resolveWebhookCredentials(
        subdomain,
      );

      // Auth strategy 1: URL-based token (works on all Zendesk plans)
      const queryToken = (request.query as Record<string, string>)?.token;
      let authenticated = false;

      if (queryToken) {
        if (!this.config.ALLOW_INSECURE_ZENDESK_WEBHOOK_TOKEN) {
          logger.warn("Zendesk query-token webhook authentication is disabled");
          throw new WebhookVerificationError("Zendesk query-token authentication is disabled");
        }
        if (!webhookToken) {
          logger.error("No Zendesk webhook token configured");
          throw new WebhookVerificationError("Webhook token not configured");
        }
        if (queryToken === webhookToken) {
          authenticated = true;
        } else {
          logger.warn("Zendesk webhook token mismatch");
          throw new WebhookVerificationError("Invalid webhook token");
        }
      }

      // Auth strategy 2: HMAC signature (requires Zendesk signing key — plan-dependent)
      if (!authenticated) {
        const signature = request.headers["x-zendesk-webhook-signature"] as
          | string
          | undefined;
        const timestamp = request.headers[
          "x-zendesk-webhook-signature-timestamp"
        ] as string | undefined;

        if (signature && timestamp && webhookSecret) {
          const rawBody =
            (request as any).rawBody ??
            (typeof request.body === "string"
              ? request.body
              : JSON.stringify(request.body));

          if (this.verifySignature(signature, timestamp, rawBody, webhookSecret)) {
            authenticated = true;
          } else {
            logger.warn("Zendesk HMAC signature verification failed");
            throw new WebhookVerificationError("Invalid webhook signature");
          }
        }
      }

      if (!authenticated) {
        if (!webhookToken && !webhookSecret) {
          logger.error("No Zendesk webhook auth configured (no token and no signing secret)");
          throw new WebhookVerificationError("Webhook authentication not configured");
        }
        logger.warn(
          { hasToken: !!webhookToken, hasSecret: !!webhookSecret, hasQueryToken: !!queryToken },
          "Zendesk webhook request missing authentication",
        );
        throw new WebhookVerificationError("Missing webhook authentication");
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

      const sourceIdentifier =
        parsed.data.account?.subdomain ?? this.config.ZENDESK_SUBDOMAIN ?? "default";
      const resolved = await this.tenantResolver.resolveExisting("zendesk", sourceIdentifier, {
        explicitTenantId: this.config.ZENDESK_TENANT_ID,
      });
      if (!resolved) {
        throw new WebhookVerificationError("Zendesk source is not linked to a tenant");
      }

      // Skip processing if the tenant has been deactivated
      if (resolved.tenantStatus === "inactive" || resolved.tenantStatus === "suspended") {
        logger.warn({ tenantId: resolved.tenantId }, "Tenant is inactive, skipping webhook");
        return reply.status(200).send({ received: true, skipped: "tenant_inactive" });
      }

      const normalized = mapZendeskToNormalized(parsed.data, resolved.tenantId);

      // Fetch thread comments (use threadId, not the composite externalId)
      if (normalized.threadId) {
        try {
          const resolvedClient = await this.ensureClient(resolved.tenantId);
          normalized.thread = await resolvedClient.fetchTicketComments(
            normalized.threadId,
          );
        } catch (err) {
          logger.warn(
            { threadId: normalized.threadId, error: err },
            "Failed to fetch ticket comments, continuing without thread",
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
        thread: normalized.thread,
        threadId: normalized.threadId,
        replyMetadata: normalized.replyMetadata,
        createdAt: sourceCreatedAtOrNow(normalized.createdAt),
      }).onConflictDoNothing();

      // Check if this is a reply to an awaiting_input ticket (resume flow)
      if (normalized.threadId) {
        const awaitingSession = await this.checkAwaitingInput(normalized.tenantId, normalized.threadId);
        if (awaitingSession) {
          // Enqueue agent.resume instead of ticket.created
          const resumeQueue = new Queue("agent.resume", {
            connection: { host: this.config.REDIS_HOST, port: this.config.REDIS_PORT },
          });
          await resumeQueue.add("resume", {
            sessionId: awaitingSession.sessionId,
            userAnswer: latestHumanReplyBody(normalized.thread, normalized.description),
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
          return reply.status(200).send({ received: true, resumed: true });
        }
      }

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
      // Find the most recent ticket on this thread that's in awaiting_input status
      const [awaitingTicket] = await this.db
        .select({
          ticketId: tickets.id,
        })
        .from(tickets)
        .where(
          and(
            eq(tickets.tenantId, tenantId),
            eq(tickets.source, "zendesk"),
            eq(tickets.threadId, threadId),
            eq(tickets.status, "awaiting_input"),
          ),
        )
        .limit(1);

      if (!awaitingTicket) return null;

      // Find the active session for this ticket, joining to environmentConfigs
      // for the real backend type and configuration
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
  private verifySignature(
    signature: string,
    timestamp: string,
    body: string,
    secret: string,
  ): boolean {
    const parsedTimestamp = Number.parseInt(timestamp, 10);
    if (!Number.isFinite(parsedTimestamp) || Math.abs(Date.now() / 1000 - parsedTimestamp) > 300) {
      return false;
    }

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
  const parsedTimestamp = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(parsedTimestamp) || Math.abs(Date.now() / 1000 - parsedTimestamp) > 300) {
    return false;
  }

  const signBody = timestamp + body;
  const hmac = createHmac("sha256", secret).update(signBody).digest("base64");

  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(hmac));
  } catch {
    return false;
  }
}
