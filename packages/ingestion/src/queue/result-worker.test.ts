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

function makeDbMock() {
  const ticketUpdate = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
  };

  const ticketSelect = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([{ source: "gchat" }]),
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
  const select = vi.fn(() => ticketSelect);

  return {
    update,
    insert,
    select,
    ticketUpdate,
    ticketSelect,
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
    const db = makeDbMock();
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue(undefined),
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
    expect(outputRegistry.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "resolved",
        ticketId: "22222222-2222-2222-2222-222222222222",
        tenantId: "tenant-1",
      }),
    );
  });

  it("keeps needs_input on the existing run row when runId is present", async () => {
    const db = makeDbMock();
    const outputRegistry = {
      dispatch: vi.fn().mockResolvedValue(undefined),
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
        runId: "33333333-3333-3333-3333-333333333333",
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
});
