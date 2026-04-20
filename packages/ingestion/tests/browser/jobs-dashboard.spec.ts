import { expect, test } from "@playwright/test";

import { mockApi } from "../support/mocks.js";

test("shows durable run explorer data on the jobs detail view", async ({ page }) => {
  await mockApi(page, "**/api/admin/jobs?*", {
    jobs: [
      {
        ticketId: "ticket-1",
        title: "Fix flaky build",
        source: "slack",
        status: "pr_created",
        runStatus: "pr_created",
        sessionStatus: "completed",
        classification: "bug",
        targetRepo: "acme/web",
        sessionId: "session-1",
        createdAt: "2026-04-20T10:00:00.000Z",
        startedAt: "2026-04-20T10:01:00.000Z",
        completedAt: "2026-04-20T10:02:00.000Z",
        durationSeconds: 60,
      },
    ],
    totalCount: 1,
    stats: { total: 1, running: 0, completed: 1, failed: 0 },
  });
  await mockApi(page, "**/api/admin/jobs/ticket-1/detail", {
    ticket: {
      id: "ticket-1",
      title: "Fix flaky build",
      description: "The build fails on retry.",
      source: "slack",
      createdAt: "2026-04-20T10:00:00.000Z",
      classification: "bug",
    },
    runs: [
      {
        id: "run-1",
        ticketId: "ticket-1",
        status: "pr_created",
        targetRepo: "acme/web",
        branchName: "ticket-to-pr/flaky-build",
        runtimeSpecId: "runtime-spec-1",
        prUrl: "https://github.com/acme/web/pull/42",
        prNumber: 42,
        filesChanged: ["src/build.ts"],
        durationSeconds: 60,
      },
    ],
    sessions: [
      {
        id: "session-1",
        ticketId: "ticket-1",
        agentBackend: "codex",
        pipelineSummary: { stages: [] },
        result: { response: "Fixed and opened a PR." },
      },
    ],
    runProjections: {
      "run-1": {
        timeline: [
          { id: 1, label: "thread.started", payload: {} },
          { id: 2, label: "turn.started", payload: { turn_id: "turn-1" } },
        ],
        artifacts: [
          { key: "runtime-spec", kind: "application/json", path: "/tmp/runtime-spec.json" },
          { key: "codex-output", kind: "application/x-ndjson", path: "/tmp/codex-output.jsonl" },
        ],
      },
    },
  });

  await page.goto("/admin/jobs/");
  await page.getByText("Fix flaky build").click();

  await expect(page.getByTestId("run-explorer")).toBeVisible();
  await expect(page.getByTestId("run-metadata-runtime-spec")).toContainText("runtime-spec-1");
  await expect(page.getByTestId("run-timeline")).toContainText("thread.started");
  await expect(page.getByTestId("run-artifacts")).toContainText("codex-output");
});
