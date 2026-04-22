import { describe, expect, it } from "vitest";

import {
  combineThreadContext,
  loadLatestStoredThreadSnapshot,
  mergeThreadMessages,
} from "./thread-snapshot.js";

describe("thread snapshot fallback", () => {
  it("merges stored and current thread messages when provider history is unavailable", () => {
    const combined = combineThreadContext({
      currentThread: [
        {
          author: "Karan",
          body: "Can you also explain the retry logic?",
          timestamp: "2026-04-21T10:02:00.000Z",
        },
      ],
      storedThread: [
        {
          author: "Karan",
          body: "How does the deploy fallback work?",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
        {
          author: "Agent",
          body: "It falls back to the last good artifact.",
          timestamp: "2026-04-21T10:01:00.000Z",
          isAgent: true,
        },
      ],
    });

    expect(combined.source).toBe("stored_snapshot");
    expect(combined.thread).toEqual([
      {
        author: "Karan",
        body: "How does the deploy fallback work?",
        timestamp: "2026-04-21T10:00:00.000Z",
      },
      {
        author: "Agent",
        body: "It falls back to the last good artifact.",
        timestamp: "2026-04-21T10:01:00.000Z",
        isAgent: true,
      },
      {
        author: "Karan",
        body: "Can you also explain the retry logic?",
        timestamp: "2026-04-21T10:02:00.000Z",
      },
    ]);
  });

  it("deduplicates overlapping provider and stored history while keeping chronological order", () => {
    const merged = mergeThreadMessages(
      [
        {
          author: "Karan",
          body: "Original report",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
      ],
      [
        {
          author: "Karan",
          body: "Original report",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
        {
          author: "Agent",
          body: "I checked the repo and found the config path.",
          timestamp: "2026-04-21T10:01:00.000Z",
          isAgent: true,
        },
      ],
      [
        {
          author: "Karan",
          body: "Thanks, where is that configured?",
          timestamp: "2026-04-21T10:02:00.000Z",
        },
      ],
    );

    expect(merged).toEqual([
      {
        author: "Karan",
        body: "Original report",
        timestamp: "2026-04-21T10:00:00.000Z",
      },
      {
        author: "Agent",
        body: "I checked the repo and found the config path.",
        timestamp: "2026-04-21T10:01:00.000Z",
        isAgent: true,
      },
      {
        author: "Karan",
        body: "Thanks, where is that configured?",
        timestamp: "2026-04-21T10:02:00.000Z",
      },
    ]);
  });

  it("prefers provider history when available and records the richer source", () => {
    const combined = combineThreadContext({
      currentThread: [
        {
          author: "Karan",
          body: "Newest message",
          timestamp: "2026-04-21T10:03:00.000Z",
        },
      ],
      storedThread: [
        {
          author: "Karan",
          body: "Oldest message",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
      ],
      providerThread: [
        {
          author: "Karan",
          body: "Oldest message",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
        {
          author: "Karan",
          body: "Newest message",
          timestamp: "2026-04-21T10:03:00.000Z",
        },
      ],
    });

    expect(combined.source).toBe("provider_plus_stored");
    expect(combined.thread).toHaveLength(2);
  });

  it("hydrates the latest delivered agent reply from session state when the stored ticket thread lags behind", async () => {
    const latestTicketRow = {
      id: "ticket-2",
      thread: [
        {
          author: "Karan",
          body: "How does the deploy fallback work?",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
        {
          author: "Karan",
          body: "Can you also explain the retry logic?",
          timestamp: "2026-04-21T10:02:00.000Z",
        },
      ],
    };
    const latestSessionRow = {
      status: "completed",
      agentBackend: "codex",
      completedAt: new Date("2026-04-21T10:01:00.000Z"),
      error: null,
      result: {
        response: "It falls back to the last good artifact.",
        deliverySuccessfulChannels: ["gchat-notifier"],
      },
    };

    let selectCall = 0;
    const db = {
      select() {
        selectCall += 1;
        if (selectCall === 1) {
          return {
            from() {
              return {
                where() {
                  return {
                    orderBy() {
                      return {
                        limit: async () => [latestTicketRow],
                      };
                    },
                  };
                },
              };
            },
          };
        }

        return {
          from() {
            return {
              where() {
                return {
                  orderBy() {
                    return {
                      limit: async () => [latestSessionRow],
                    };
                  },
                };
              },
            };
          },
        };
      },
    } as any;

    const snapshot = await loadLatestStoredThreadSnapshot(db, {
      tenantId: "tenant-1",
      source: "gchat",
      threadId: "thread-1",
    });

    expect(snapshot).toEqual([
      {
        author: "Karan",
        body: "How does the deploy fallback work?",
        timestamp: "2026-04-21T10:00:00.000Z",
      },
      {
        author: "codex",
        body: "It falls back to the last good artifact.",
        timestamp: "2026-04-21T10:01:00.000Z",
        isAgent: true,
      },
      {
        author: "Karan",
        body: "Can you also explain the retry logic?",
        timestamp: "2026-04-21T10:02:00.000Z",
      },
    ]);
  });
});
