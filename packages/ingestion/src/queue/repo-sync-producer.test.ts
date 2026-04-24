import { describe, expect, it, vi } from "vitest";

import { buildRepoSyncJobId, enqueueRepoSync } from "./repo-sync-producer.js";

describe("buildRepoSyncJobId", () => {
  it("produces BullMQ-safe ids without colons for tenant-scoped syncs", () => {
    const jobId = buildRepoSyncJobId("kc04");

    expect(jobId).toMatch(/^repo-sync-/);
    expect(jobId.includes(":")).toBe(false);
  });

  it("produces deterministic BullMQ-safe ids for targeted repo syncs", () => {
    const first = buildRepoSyncJobId("kc04", "kc04/Appointment-slots-viewer");
    const second = buildRepoSyncJobId("kc04", "kc04/Appointment-slots-viewer");

    expect(first).toBe(second);
    expect(first.includes(":")).toBe(false);
    expect(first).toContain("kc04-appointment-slots-viewer");
  });
});

describe("enqueueRepoSync", () => {
  it("uses the safe job id when queueing a targeted repo sync", async () => {
    const add = vi.fn(async (_name: string, _payload: unknown, options: { jobId: string }) => ({
      id: options.jobId,
    }));

    const jobId = await enqueueRepoSync({
      add,
    } as any, {
      tenantId: "kc04",
      trigger: "admin.repo_selection",
      repos: [
        {
          fullName: "kc04/Appointment-slots-viewer",
          defaultBranch: "main",
          action: "selected",
        },
      ],
      enqueuedAt: new Date("2026-04-22T11:30:00.000Z").toISOString(),
    });

    expect(jobId.includes(":")).toBe(false);
    expect(add).toHaveBeenCalledWith(
      "sync",
      expect.any(Object),
      expect.objectContaining({
        jobId,
      }),
    );
  });
});
