import { and, desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { agentSessions, tickets } from "../../db/schema.js";
import type { ThreadMessage, TicketSourceType } from "../types.js";
import { buildAgentThreadMessageFromSession } from "../../shared/agent-thread-message.js";

export type ThreadContextSource =
  | "message_only"
  | "stored_snapshot"
  | "provider_fetch"
  | "provider_plus_stored";

export async function loadLatestStoredThreadSnapshot(
  db: NodePgDatabase<any>,
  options: {
    tenantId: string;
    source: TicketSourceType;
    threadId?: string;
  },
): Promise<ThreadMessage[]> {
  if (!options.threadId) {
    return [];
  }

  const [row] = await db
    .select({ id: tickets.id, thread: tickets.thread })
    .from(tickets)
    .where(
      and(
        eq(tickets.tenantId, options.tenantId),
        eq(tickets.source, options.source),
        eq(tickets.threadId, options.threadId),
      ),
    )
    .orderBy(desc(tickets.createdAt))
    .limit(1);

  const thread = normalizeThreadMessages(row?.thread);
  if (!row?.id) {
    return thread;
  }

  const [latestSession] = await db
    .select({
      status: agentSessions.status,
      agentBackend: agentSessions.agentBackend,
      completedAt: agentSessions.completedAt,
      result: agentSessions.result,
      error: agentSessions.error,
    })
    .from(agentSessions)
    .where(eq(agentSessions.ticketId, row.id))
    .orderBy(desc(agentSessions.createdAt))
    .limit(1);

  const deliveredReply = buildAgentThreadMessageFromSession({
    sessionResult: latestSession?.result,
    sessionStatus: latestSession?.status,
    sessionError: latestSession?.error,
    author: latestSession?.agentBackend ?? "Agent",
    deliveredAt:
      latestSession?.completedAt?.toISOString?.() ??
      latestSession?.completedAt?.toString?.() ??
      null,
  });

  return deliveredReply
    ? mergeThreadMessages(thread, [deliveredReply])
    : thread;
}

export function combineThreadContext(options: {
  currentThread: ThreadMessage[] | null | undefined;
  providerThread?: ThreadMessage[] | null | undefined;
  storedThread?: ThreadMessage[] | null | undefined;
}): {
  thread: ThreadMessage[];
  source: ThreadContextSource;
} {
  const currentThread = normalizeThreadMessages(options.currentThread);
  const providerThread = normalizeThreadMessages(options.providerThread);
  const storedThread = normalizeThreadMessages(options.storedThread);

  if (providerThread.length > 0) {
    return {
      thread: mergeThreadMessages(storedThread, providerThread, currentThread),
      source: storedThread.length > 0 ? "provider_plus_stored" : "provider_fetch",
    };
  }

  if (storedThread.length > 0) {
    return {
      thread: mergeThreadMessages(storedThread, currentThread),
      source: "stored_snapshot",
    };
  }

  return {
    thread: currentThread,
    source: "message_only",
  };
}

export function mergeThreadMessages(
  ...groups: Array<ThreadMessage[] | null | undefined>
): ThreadMessage[] {
  const entries: Array<ThreadMessage & { __sortIndex: number; __timestampMs: number | null }> = [];
  const seen = new Set<string>();
  let sortIndex = 0;

  for (const group of groups) {
    for (const message of normalizeThreadMessages(group)) {
      const key = [
        message.author,
        message.timestamp,
        message.isAgent ? "1" : "0",
        message.body,
      ].join("\u0000");

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      const timestampMs = Date.parse(message.timestamp);
      entries.push({
        ...message,
        __sortIndex: sortIndex++,
        __timestampMs: Number.isNaN(timestampMs) ? null : timestampMs,
      });
    }
  }

  entries.sort((left, right) => {
    if (left.__timestampMs !== null && right.__timestampMs !== null && left.__timestampMs !== right.__timestampMs) {
      return left.__timestampMs - right.__timestampMs;
    }
    if (left.__timestampMs === null && right.__timestampMs !== null) {
      return 1;
    }
    if (left.__timestampMs !== null && right.__timestampMs === null) {
      return -1;
    }
    return left.__sortIndex - right.__sortIndex;
  });

  return entries.map(({ __sortIndex: _sortIndex, __timestampMs: _timestampMs, ...message }) => message);
}

function normalizeThreadMessages(value: unknown): ThreadMessage[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }

    const candidate = entry as Record<string, unknown>;
    const author = typeof candidate.author === "string" ? candidate.author.trim() : "";
    const body = typeof candidate.body === "string" ? candidate.body : "";
    const timestamp = typeof candidate.timestamp === "string" ? candidate.timestamp : "";
    const isAgent = typeof candidate.isAgent === "boolean" ? candidate.isAgent : undefined;

    if (!author || !body || !timestamp) {
      return [];
    }

    return [{ author, body, timestamp, isAgent }];
  });
}
