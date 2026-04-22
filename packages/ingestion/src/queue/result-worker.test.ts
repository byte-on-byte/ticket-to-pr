import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentRuns, agentSessions, tickets } from "../db/schema.js";

const workerState = vi.hoisted(() => ({
  handler: undefined as undefined | ((job: { id?: string; data: any }) => Promise<void>),
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation((_queueName, handler) => {
    workerState.handler = handler;
    return {
      on: vi.fn(),
    };
  }),
}));

const { createResultWorker } = await import("./result-worker.js");

function makeDbMock(options?: {
  existingRunStartedAt?: Date | null;
  existingSessionResult?: Record<string, unknown>;
  existingTicketThread?: Array<Record<string, unknown>>;
}) {
  const existingRunStartedAt = options?.existingRunStartedAt ?? null;
  const existingSessionResult = options?.existingSessionResult ?? {};
  const existingTicketThread = options?.existingTicketThread ?? [];

  const ticketUpdate = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
  };

  const runUpdate = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
  };

  const runInsert = {
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([{ id: "existing-run-id" }]),
  };

  const sessionUpdate = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
  };

  const update = vi.fn((table) => {
    if (table === tickets) return ticketUpdate;
    if (table === agentRuns) return runUpdate;
    if (table === agentSessions) return sessionUpdate;
    throw new Error("Unexpected table update");
  });

  const insert = vi.fn(() => runInsert);
  const select = vi.fn(() => {
    const builder: {
      currentTable?: unknown;
      from: ReturnType<typeof vi.fn>;
      where: ReturnType<typeof vi.fn>;
      limit: ReturnType<typeof vi.fn>;
    } = {
      from: vi.fn((table) => {
        builder.currentTable = table;
        return builder;
      }),
      where: vi.fn(() => builder),
      limit: vi.fn(() => {
        if (builder.currentTable === tickets) {
          return Promise.resolve([{ source: "gchat", thread: existingTicketThread }]);
        }
        if (builder.currentTable === agentRuns) {
          return Promise.resolve(
            existingRunStartedAt ? [{ startedAt: existingRunStartedAt }] : [],
          );
        }
        if (builder.currentTable === agentSessions) {
          return Promise.resolve([{ result: existingSessionResult }]);
        }
        throw new Error("Unexpected select table");
      }),
    };
    return builder;
  });

  return {
    update,
    insert,
    select,
    ticketUpdate,
    runUpdate,
    runInsert,
    sessionUpdate,
  } as const;
}

beforeEach(() => {
  workerState.handler = undefined;
});

describe("createResultWorker", () => {
  it("updates the existing agent run when result payload already has runId", async () => {
    const db = makeDbMock({
      existingRunStartedAt: new Date("2026-04-20T09:58:00.000Z"),
    });
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue({
        attemptedChannels: ["gchat-notifier"],
        successfulChannels: ["gchat-notifier"],
        failures: [],
      }),
    } as any;

    createResultWorker({ REDIS_HOST: "127.0.0.1", REDIS_PORT: 6379 } as any, db as any, outputRegistry);

    expect(workerState.handler).toBeDefined();

    await workerState.handler?.({
      id: "job-1",
      data: {
        runId: "11111111-1111-1111-1111-111111111111",
        ticketId: "22222222-2222-2222-2222-222222222222",
        tenantId: "tenant-1",
        status: "resolved",
        classification: "bug",
        classificationConfidence: 0.91,
        targetRepos: ["acme/web-app"],
        branchName: "ticket-to-pr/phase-1",
        completedAt: "2026-04-20T10:00:00.000Z",
        durationSeconds: 18.4,
        diffs: {
          "acme/web-app": "diff --git a/src/index.ts b/src/index.ts",
        },
        filesChanged: {
          "acme/web-app": [{ path: "src/index.ts", content: "updated", status: "modified" }],
        },
      },
    });

    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).toHaveBeenCalledWith(agentRuns);
    expect(db.runUpdate.set).toHaveBeenCalledWith(
      expect.objectContaining({
        durationSeconds: "120",
      }),
    );
    expect(db.runUpdate.set).toHaveBeenCalledWith(
      expect.not.objectContaining({
        startedAt: expect.anything(),
      }),
    );
    expect(outputRegistry.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "resolved",
        ticketId: "22222222-2222-2222-2222-222222222222",
        tenantId: "tenant-1",
      }),
    );
  });

  it("keeps needs_input on the existing run row when runId is present", async () => {
    const db = makeDbMock({
      existingSessionResult: {
        keepMe: "still-here",
      },
    });
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue({
        attemptedChannels: ["gchat-notifier"],
        successfulChannels: ["gchat-notifier"],
        failures: [],
      }),
    } as any;

    createResultWorker({ REDIS_HOST: "127.0.0.1", REDIS_PORT: 6379 } as any, db as any, outputRegistry);

    await workerState.handler?.({
      id: "job-2",
      data: {
        runId: "33333333-3333-3333-3333-333333333333",
        sessionId: "44444444-4444-4444-4444-444444444444",
        ticketId: "55555555-5555-5555-5555-555555555555",
        tenantId: "tenant-1",
        status: "needs_input",
        classification: "feature",
        classificationConfidence: 0.72,
        runtimeProfileId: "66666666-6666-6666-6666-666666666666",
        runtimeSpecId: "77777777-7777-7777-7777-777777777777",
        artifactKeys: ["prompt", "runtime-spec", "result"],
        eventStats: { captured: 5, persisted: 5, lastSequence: 5 },
        targetRepos: ["acme/web-app"],
        branchName: "ticket-to-pr/phase-1-question",
        question: "Which config file should I update?",
      },
    });

    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).toHaveBeenCalledWith(agentRuns);
    expect(db.update).toHaveBeenCalledWith(tickets);
    expect(db.update).toHaveBeenCalledWith(agentSessions);
    expect(db.sessionUpdate.set).toHaveBeenCalledWith({
      result: {
        keepMe: "still-here",
        phase1Runtime: true,
        runId: "33333333-3333-3333-3333-333333333333",
        runtimeProfileId: "66666666-6666-6666-6666-666666666666",
        runtimeSpecId: "77777777-7777-7777-7777-777777777777",
        artifactKeys: ["prompt", "runtime-spec", "result"],
        eventStats: { captured: 5, persisted: 5, lastSequence: 5 },
        targetRepos: ["acme/web-app"],
        branchName: "ticket-to-pr/phase-1-question",
      },
    });
    expect(outputRegistry.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "needs_input",
        agentQuestion: "Which config file should I update?",
        sessionId: "44444444-4444-4444-4444-444444444444",
      }),
    );
  });

  it("preserves repo-selection resume state when needs_input has no runId", async () => {
    const db = makeDbMock({
      existingSessionResult: {
        originalTicket: { id: "ticket-1" },
        tenantId: "tenant-1",
        followUpContext: { branchName: "prev-branch" },
      },
    });
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue({
        attemptedChannels: ["gchat-notifier"],
        successfulChannels: ["gchat-notifier"],
        failures: [],
      }),
    } as any;

    createResultWorker({ REDIS_HOST: "127.0.0.1", REDIS_PORT: 6379 } as any, db as any, outputRegistry);

    await workerState.handler?.({
      id: "job-3",
      data: {
        sessionId: "44444444-4444-4444-4444-444444444444",
        ticketId: "55555555-5555-5555-5555-555555555555",
        tenantId: "tenant-1",
        status: "needs_input",
        classification: "unknown",
        classificationConfidence: 0.4,
        targetRepos: ["acme/web-app"],
        branchName: "ticket-to-pr/repo-selection",
        question: "Which repo should I update?",
      },
    });

    expect(db.sessionUpdate.set).toHaveBeenCalledWith({
      result: {
        originalTicket: { id: "ticket-1" },
        tenantId: "tenant-1",
        followUpContext: { branchName: "prev-branch" },
        targetRepos: ["acme/web-app"],
        branchName: "ticket-to-pr/repo-selection",
      },
    });
  });

  it("persists delivery failures on the session result for terminal outcomes", async () => {
    const db = makeDbMock({
      existingSessionResult: {
        response: "Existing response",
      },
    });
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue({
        attemptedChannels: ["slack-notifier"],
        successfulChannels: [],
        failures: [
          {
            channelId: "slack-notifier",
            error: "Slack bot is not a member of channel C12345. Invite the app to the channel and retry.",
          },
        ],
      }),
    } as any;

    createResultWorker({ REDIS_HOST: "127.0.0.1", REDIS_PORT: 6379 } as any, db as any, outputRegistry);

    await workerState.handler?.({
      id: "job-4",
      data: {
        runId: "88888888-8888-8888-8888-888888888888",
        sessionId: "99999999-9999-9999-9999-999999999999",
        ticketId: "10101010-1010-1010-1010-101010101010",
        tenantId: "tenant-1",
        status: "answered",
        classification: "unknown",
        classificationConfidence: 0.88,
        response: "Here is how the current behavior works.",
      },
    });

    expect(db.update).toHaveBeenCalledWith(agentSessions);
    expect(db.sessionUpdate.set).toHaveBeenLastCalledWith({
      result: {
        response: "Existing response",
        deliveryAttemptedChannels: ["slack-notifier"],
        deliverySuccessfulChannels: [],
        deliveryFailures: [
          {
            channelId: "slack-notifier",
            error: "Slack bot is not a member of channel C12345. Invite the app to the channel and retry.",
          },
        ],
      },
    });
  });

  it("appends successful outbound agent replies to the stored ticket thread snapshot", async () => {
    const db = makeDbMock({
      existingTicketThread: [
        {
          author: "Karan",
          body: "How does the deploy fallback work?",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
      ],
    });
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue({
        attemptedChannels: ["gchat-notifier"],
        successfulChannels: ["gchat-notifier"],
        failures: [],
      }),
    } as any;

    createResultWorker({ REDIS_HOST: "127.0.0.1", REDIS_PORT: 6379 } as any, db as any, outputRegistry);

    await workerState.handler?.({
      id: "job-5",
      data: {
        runId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        sessionId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        ticketId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        tenantId: "tenant-1",
        status: "answered",
        classification: "unknown",
        classificationConfidence: 0.93,
        agentBackend: "codex",
        completedAt: "2026-04-21T10:05:00.000Z",
        response: "The fallback uses the last successful artifact when the health check fails.",
      },
    });

    expect(db.update).toHaveBeenCalledWith(tickets);
    expect(db.ticketUpdate.set).toHaveBeenLastCalledWith({
      thread: [
        {
          author: "Karan",
          body: "How does the deploy fallback work?",
          timestamp: "2026-04-21T10:00:00.000Z",
        },
        {
          author: "codex",
          body: "The fallback uses the last successful artifact when the health check fails.",
          timestamp: "2026-04-21T10:05:00.000Z",
          isAgent: true,
        },
      ],
      updatedAt: expect.any(Date),
    });
  });
});
