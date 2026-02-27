import type { FastifyInstance } from "fastify";

export interface ThreadMessage {
  author: string;
  body: string;
  timestamp: string;
  isAgent?: boolean;
}

export type TicketSourceType = "zendesk" | "gchat" | "slack";

export interface NormalizedTicket {
  id: string;
  tenantId: string;
  source: TicketSourceType;
  externalId: string;
  title: string;
  description: string;
  thread: ThreadMessage[];
  tags: string[];
  threadId?: string;
  replyMetadata?: Record<string, unknown>;
  createdAt: string;
  rawPayload?: Record<string, unknown>;
}

export interface TicketSource {
  readonly sourceType: TicketSourceType;
  registerRoutes(app: FastifyInstance): void;
  fetchThread?(
    externalId: string,
    metadata?: Record<string, unknown>,
  ): Promise<ThreadMessage[]>;
}
