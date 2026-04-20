import { expect, test } from "@playwright/test";

import { mockApi, mockSse } from "../support/mocks.js";

test("shows empty durable explorer state for awaiting-input jobs", async ({ page }) => {
  await mockApi(page, "**/api/admin/jobs?*", {
    jobs: [
      {
        ticketId: "ticket-2",
        title: "Need config clarification",
        source: "zendesk",
        status: "awaiting_input",
        runStatus: "needs_input",
        sessionStatus: "awaiting_input",
        classification: "unknown",
        targetRepo: "acme/api",
        sessionId: "session-2",
        createdAt: "2026-04-20T10:00:00.000Z",
      },
    ],
    totalCount: 1,
    stats: { total: 1, running: 1, completed: 0, failed: 0 },
  });
  await mockApi(page, "**/api/admin/jobs/ticket-2/detail", {
    ticket: {
      id: "ticket-2",
      title: "Need config clarification",
      description: "Need the target config file name.",
      source: "zendesk",
      createdAt: "2026-04-20T10:00:00.000Z",
      classification: "unknown",
    },
    runs: [
      {
        id: "run-2",
        ticketId: "ticket-2",
        status: "needs_input",
        targetRepo: "acme/api",
        branchName: "ticket-to-pr/question",
      },
    ],
    sessions: [
      {
        id: "session-2",
        ticketId: "ticket-2",
        agentBackend: "codex",
        pipelineSummary: { stages: [] },
        result: { question: "Which config file should I update?" },
      },
    ],
    runProjections: {},
  });
  await mockSse(page, "**/api/admin/tickets/ticket-2/stream", [
    { type: "done", seq: -1 },
  ]);

  await page.goto("/admin/jobs/");
  await page.getByText("Need config clarification").click();

  await expect(page.getByText("Agent is awaiting input")).toBeVisible();
  await page.getByRole("button", { name: "Result" }).click();
  await expect(page.locator(".log-viewer")).toContainText("Which config file should I update?");
  await expect(page.getByTestId("run-explorer-empty")).toBeVisible();
});
