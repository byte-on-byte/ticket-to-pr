import type { FastifyInstance } from "fastify";
import { Queue } from "bullmq";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq, and } from "drizzle-orm";
import { OAuth2Client } from "google-auth-library";
import type { TicketSource, ThreadMessage } from "../types.js";
import type { Config } from "../../config.js";
import { tickets, agentSessions, environmentConfigs } from "../../db/schema.js";
import { enqueueTicket } from "../../queue/producer.js";
import { logger } from "../../shared/logger.js";
import { WebhookVerificationError } from "../../shared/errors.js";
import { gchatEventSchema, mapGChatToNormalized, isAddedToSpace } from "./mapper.js";
import { GChatClient, type GChatThreadMessage } from "./client.js";
import { describeImage } from "../shared/image-describer.js";
import { detectFollowUp } from "../../services/follow-up-detector.js";
import type { TenantResolver } from "../../services/tenant-resolver.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { resolveWebhookTenantId } from "../../services/tenant-context.js";
import {
  firstMeaningfulThreadMessage,
  latestHumanReplyBody,
  sourceCreatedAtOrNow,
} from "../shared/thread-context.js";
import {
  combineThreadContext,
  loadLatestStoredThreadSnapshot,
} from "../shared/thread-snapshot.js";

const GCHAT_ISSUER = "chat@system.gserviceaccount.com";
const GCHAT_CERTS_URL = "https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com";
const gchatTokenClient = new OAuth2Client();
let cachedGChatCerts:
  | {
      certs: Record<string, string>;
      expiresAt: number;
    }
  | null = null;

function extractBearerToken(header?: string): string | undefined {
  if (!header?.startsWith("Bearer ")) return undefined;
  return header.slice(7);
}

function isProjectNumberAudience(audience: string): boolean {
  return /^\d+$/.test(audience.trim());
}

function parseMaxAgeSeconds(cacheControl?: string | null): number | null {
  if (!cacheControl) {
    return null;
  }

  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) {
    return null;
  }

  const seconds = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

async function loadGChatCerts(fetchImpl: typeof fetch = fetch): Promise<Record<string, string>> {
  if (cachedGChatCerts && cachedGChatCerts.expiresAt > Date.now()) {
    return cachedGChatCerts.certs;
  }

  const response = await fetchImpl(GCHAT_CERTS_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Google Chat certs: ${response.status}`);
  }

  const certs = await response.json() as Record<string, string>;
  const maxAgeSeconds = parseMaxAgeSeconds(response.headers.get("cache-control")) ?? 3600;
  cachedGChatCerts = {
    certs,
    expiresAt: Date.now() + (maxAgeSeconds * 1000),
  };
  return certs;
}

export async function verifyGChatBearerToken(
  config: Pick<Config, "GCHAT_AUTH_AUDIENCE" | "SERVICE_BASE_URL" | "PORT">,
  header?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const bearer = extractBearerToken(header);
  if (!bearer) {
    return false;
  }

  const audience = config.GCHAT_AUTH_AUDIENCE
    ?? `${config.SERVICE_BASE_URL ?? `http://localhost:${config.PORT}`}/webhooks/gchat`;

  try {
    if (isProjectNumberAudience(audience)) {
      const certs = await loadGChatCerts(fetchImpl);
      const ticket = await gchatTokenClient.verifySignedJwtWithCertsAsync(
        bearer,
        certs,
        audience,
        [GCHAT_ISSUER],
      );
      const payload = ticket.getPayload();
      return payload?.iss === GCHAT_ISSUER && payload?.aud === audience;
    }

    const ticket = await gchatTokenClient.verifyIdToken({
      idToken: bearer,
      audience,
    });
    const payload = ticket.getPayload();
    return !!payload?.email_verified && payload.email === GCHAT_ISSUER;
  } catch (error) {
    logger.warn({ error, audience }, "Failed to verify Google Chat bearer token");
    return false;
  }
}

export function extractGChatSourceIdentifier(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }

  const event = payload as Record<string, any>;
  return event.chat?.messagePayload?.space?.name
    ?? event.space?.name
    ?? event.message?.space?.name;
}

export async function resolveGChatWebhookTokenForRequest(
  config: Config,
  db: NodePgDatabase<any>,
  credentialResolver: CredentialResolver | null,
  options: {
    sourceIdentifier?: string;
  },
): Promise<string | null> {
  if (config.GCHAT_WEBHOOK_TOKEN) {
    return config.GCHAT_WEBHOOK_TOKEN;
  }
  if (!credentialResolver) {
    return null;
  }

  const tenantId = await resolveWebhookTenantId(db, {
    explicitTenantId: config.GCHAT_TENANT_ID,
    sourceType: "gchat",
    sourceIdentifier: options.sourceIdentifier,
  });

  if (!tenantId) {
    return null;
  }

  const creds = await credentialResolver.resolve("gchat", tenantId);
  return creds.webhookToken || null;
}

export class GChatSource implements TicketSource {
  readonly sourceType = "gchat" as const;
  private client: GChatClient;
  private credentialResolver: CredentialResolver | null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
    private queue: Queue,
    private tenantResolver: TenantResolver,
    credentialResolver?: CredentialResolver,
  ) {
    this.client = new GChatClient(config);
    this.credentialResolver = credentialResolver ?? null;
  }

  /**
   * Resolve the webhook token — from env var first, then from DB credentials.
   */
  private async resolveWebhookToken(
    sourceIdentifier?: string,
  ): Promise<string | null> {
    return resolveGChatWebhookTokenForRequest(
      this.config,
      this.db,
      this.credentialResolver,
      { sourceIdentifier },
    );
  }

  private async verifyGoogleChatAuthorization(header?: string): Promise<boolean> {
    return verifyGChatBearerToken(this.config, header);
  }

  /**
   * Resolve a GChatClient with auth — prefer DB credentials, fall back to env-var client.
   */
  private async ensureClient(tenantId: string): Promise<GChatClient> {
    if (!this.credentialResolver) return this.client;

    try {
      const creds = await this.credentialResolver.resolve("gchat", tenantId);
      if (creds.serviceAccountKey || creds.serviceAccountKeyPath || creds.oauthClientId) {
        return GChatClient.fromCredentials({
          serviceAccountKey: creds.serviceAccountKey ?? creds.serviceAccountKeyPath,
          oauthClientId: creds.oauthClientId,
          oauthClientSecret: creds.oauthClientSecret,
          oauthRefreshToken: creds.oauthRefreshToken ?? creds.googleRefreshToken,
          oauthAccessToken: creds.googleAccessToken,
        });
      }
    } catch (err) {
      logger.warn({ tenantId, error: err }, "Failed to resolve GChat credentials from DB");
    }

    return this.client;
  }

  registerRoutes(app: FastifyInstance): void {
    app.post("/webhooks/gchat", async (request, reply) => {
      const sourceIdentifier = extractGChatSourceIdentifier(request.body);
      const validBearer = await this.verifyGoogleChatAuthorization(request.headers.authorization);

      if (!validBearer) {
        if (!this.config.ALLOW_INSECURE_GCHAT_WEBHOOK_TOKEN) {
          throw new WebhookVerificationError("Invalid Google Chat bearer token");
        }

        const authToken = (request.query as Record<string, string>)?.token
          ?? extractBearerToken(request.headers.authorization);
        const expectedToken = await this.resolveWebhookToken(sourceIdentifier);
        if (!expectedToken) {
          logger.error("No GChat webhook token configured (env or DB)");
          throw new WebhookVerificationError("Webhook token not configured");
        }
        if (authToken !== expectedToken) {
          throw new WebhookVerificationError("Invalid GChat webhook token");
        }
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

      // Extract space identifier for tenant resolution
      const effectiveSourceIdentifier = sourceIdentifier ?? "default";

      // Handle ADDED_TO_SPACE — create source connection and acknowledge
      if (isAddedToSpace(event)) {
        const explicitTenantId = this.config.GCHAT_TENANT_ID;
        if (explicitTenantId) {
          await this.tenantResolver.bindSourceConnection(
            "gchat",
            effectiveSourceIdentifier,
            explicitTenantId,
            { gchat_space: effectiveSourceIdentifier },
          );
          logger.info(
            { tenantId: explicitTenantId, space: effectiveSourceIdentifier },
            "GChat source connection created on ADDED_TO_SPACE",
          );
        } else {
          logger.warn(
            { space: effectiveSourceIdentifier },
            "GChat app added to space without an explicit tenant binding",
          );
        }
        return reply
          .status(200)
          .send({ text: "Thanks for adding me! I'll process support tickets posted here." });
      }

      const resolved = await this.tenantResolver.resolveExisting("gchat", effectiveSourceIdentifier, {
        explicitTenantId: this.config.GCHAT_TENANT_ID,
      });
      if (!resolved) {
        throw new WebhookVerificationError("Google Chat space is not linked to a tenant");
      }

      // Skip processing if the tenant has been deactivated
      if (resolved.tenantStatus === "inactive" || resolved.tenantStatus === "suspended") {
        logger.warn({ tenantId: resolved.tenantId }, "Tenant is inactive, skipping webhook");
        return reply.status(200).send({ text: "" });
      }

      // Normalize (returns null for non-MESSAGE events)
      const normalized = mapGChatToNormalized(event, resolved.tenantId);

      if (!normalized) {
        return reply.status(200).send({ text: "" });
      }

      // Fetch full thread context
      const spaceName = normalized.replyMetadata?.gchat_space as string | undefined;
      const threadName = normalized.replyMetadata?.gchat_thread as string | undefined;
      const storedThread = await loadLatestStoredThreadSnapshot(this.db, {
        tenantId: normalized.tenantId,
        source: normalized.source,
        threadId: normalized.threadId,
      });
      let threadContextSource = storedThread.length > 0 ? "stored_snapshot" : "message_only";

      if (spaceName && threadName) {
        try {
          const resolvedClient = await this.ensureClient(resolved.tenantId);
          const threadMessages = await resolvedClient.fetchThreadMessages(spaceName, threadName);

          if (threadMessages.length > 0) {
            logger.info(
              { spaceName, threadName, count: threadMessages.length },
              "Fetched thread messages",
            );

            // Describe image attachments and preserve non-image media hints
            const enrichedThread = await this.enrichWithAttachmentContext(
              threadMessages,
              resolvedClient,
              resolved.tenantId,
            );
            const combined = combineThreadContext({
              currentThread: normalized.thread,
              providerThread: enrichedThread,
              storedThread,
            });
            normalized.thread = combined.thread;
            threadContextSource = combined.source;
          }
        } catch (err) {
          logger.warn(
            { spaceName, threadName, error: err },
            "Failed to fetch thread messages, continuing with single message",
          );
        }
      }

      if (threadContextSource === "stored_snapshot") {
        const combined = combineThreadContext({
          currentThread: normalized.thread,
          storedThread,
        });
        normalized.thread = combined.thread;
        threadContextSource = combined.source;
      }

      const firstMessage = firstMeaningfulThreadMessage(normalized.thread);
      const latestReply = latestHumanReplyBody(normalized.thread, normalized.description);

      if (firstMessage) {
        const lines = firstMessage.body.split("\n");
        normalized.title = lines[0].substring(0, 200);
      }
      normalized.description = latestReply;
      normalized.replyMetadata = {
        ...(normalized.replyMetadata ?? {}),
        thread_context_source: threadContextSource,
      };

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

    const tenantId = (metadata?.tenantId as string | undefined) ?? this.config.GCHAT_TENANT_ID;
    const client = tenantId ? await this.ensureClient(tenantId) : this.client;
    return client.fetchThreadMessages(spaceName, threadName);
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

  private async enrichWithAttachmentContext(
    messages: GChatThreadMessage[],
    client: GChatClient,
    tenantId?: string,
  ): Promise<ThreadMessage[]> {
    const enriched: ThreadMessage[] = [];

    for (const msg of messages) {
      let body = msg.body;

      if (msg.attachments?.length) {
        for (const att of msg.attachments) {
          const label = att.contentName ?? att.name ?? "attachment";
          const isImage = att.contentType?.startsWith("image/");
          if (!isImage) {
            body += `\n[Attachment: ${label}${att.contentType ? ` (${att.contentType})` : ""}]`;
            continue;
          }
          if (!att.name || !att.contentType) {
            body += `\n[Image attachment: ${label}]`;
            continue;
          }

          try {
            logger.info(
              { contentName: att.contentName, contentType: att.contentType },
              "Describing image attachment",
            );
            const imageBuffer = await client.downloadAttachment(att.name);
            const description = await describeImage(
              imageBuffer,
              att.contentType!,
              this.config,
              this.credentialResolver,
              tenantId,
            );
            body += `\n[Image: ${description}]`;
          } catch (err) {
            logger.warn(
              { contentName: att.contentName, error: err },
              "Failed to process image attachment",
            );
            body += `\n[Image attachment: ${label} — description unavailable]`;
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
}
