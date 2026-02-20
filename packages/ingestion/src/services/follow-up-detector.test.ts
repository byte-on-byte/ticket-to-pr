import { describe, it, expect, vi, beforeEach } from "vitest";
import { detectFollowUp } from "./follow-up-detector.js";

// Build a mock DB that returns configurable results
function makeMockDb(rows: any[] = []) {
  const chain = {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(rows),
  };
  return chain as any;
}

describe("detectFollowUp", () => {
  it("returns null when threadId is undefined", async () => {
    const db = makeMockDb();
    const result = await detectFollowUp(db, "tenant-1", "gchat", undefined);
    expect(result).toBeNull();
  });

  it("returns null when no prior PR exists", async () => {
    const db = makeMockDb([]);
    const result = await detectFollowUp(db, "tenant-1", "gchat", "spaces/AAA/threads/BBB");
    expect(result).toBeNull();
  });

  it("returns context when a prior PR exists", async () => {
    const db = makeMockDb([
      {
        runId: "run-uuid-1",
        branchName: "ticket-to-pr/abc12345",
        prUrl: "https://github.com/acme/web-app/pull/42",
        prNumber: 42,
        targetRepo: "acme/web-app",
      },
    ]);

    const result = await detectFollowUp(db, "tenant-1", "gchat", "spaces/AAA/threads/BBB");

    expect(result).toEqual({
      previousRunId: "run-uuid-1",
      branchName: "ticket-to-pr/abc12345",
      prUrl: "https://github.com/acme/web-app/pull/42",
      prNumber: 42,
      targetRepo: "acme/web-app",
    });
  });

  it("returns null when branchName is missing", async () => {
    const db = makeMockDb([
      {
        runId: "run-uuid-1",
        branchName: null,
        prUrl: "https://github.com/acme/web-app/pull/42",
        prNumber: 42,
        targetRepo: "acme/web-app",
      },
    ]);

    const result = await detectFollowUp(db, "tenant-1", "zendesk", "12345");
    expect(result).toBeNull();
  });

  it("returns null when DB query throws", async () => {
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockRejectedValue(new Error("DB connection failed")),
              }),
            }),
          }),
        }),
      }),
    } as any;

    const result = await detectFollowUp(db, "tenant-1", "gchat", "spaces/AAA/threads/BBB");
    expect(result).toBeNull();
  });
});
