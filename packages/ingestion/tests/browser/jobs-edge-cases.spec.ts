import { expect, test } from "@playwright/test";

import { mockApi, mockSse } from "../support/mocks.js";

test("shows a transcript-first awaiting-input state for jobs without durable runtime events", async ({ page }) => {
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
  await expect(page.getByTestId("job-transcript")).toContainText("No Codex transcript captured yet");
  await expect(page.getByTestId("job-transcript")).toContainText("Which config file should I update?");
});

test("shows a stable empty transcript state for completed jobs without durable runtime events", async ({ page }) => {
  await mockApi(page, "**/api/admin/jobs?*", {
    jobs: [
      {
        ticketId: "ticket-3",
        title: "Audit the deploy pipeline",
        source: "slack",
        status: "resolved",
        runStatus: "resolved",
        sessionStatus: "completed",
        classification: "feature",
        targetRepo: "acme/platform",
        sessionId: "session-3",
        createdAt: "2026-04-20T10:00:00.000Z",
      },
    ],
    totalCount: 1,
    stats: { total: 1, running: 0, completed: 1, failed: 0 },
  });
  await mockApi(page, "**/api/admin/jobs/ticket-3/detail", {
    ticket: {
      id: "ticket-3",
      title: "Audit the deploy pipeline",
      description: "Collect the current deploy stages and summarize them.",
      source: "slack",
      createdAt: "2026-04-20T10:00:00.000Z",
      classification: "feature",
    },
    runs: [
      {
        id: "run-3",
        ticketId: "ticket-3",
        status: "resolved",
        targetRepo: "acme/platform",
        branchName: "ticket-to-pr/deploy-audit",
      },
    ],
    sessions: [
      {
        id: "session-3",
        ticketId: "ticket-3",
        agentBackend: "codex",
        pipelineSummary: { stages: [] },
        result: { response: "Captured the deploy stages and summarized them." },
      },
    ],
    runProjections: {
      "run-3": {
        timeline: [],
        artifacts: [],
      },
    },
  });
  await mockSse(page, "**/api/admin/tickets/ticket-3/stream", [
    { type: "done", seq: -1 },
  ]);

  await page.goto("/admin/jobs/");
  await page.getByText("Audit the deploy pipeline").click();

  await expect(page.getByTestId("job-transcript")).toContainText("No Codex transcript captured yet");
  await expect(page.getByTestId("job-transcript")).toContainText("Captured the deploy stages and summarized them.");
});

test("shows answered outcomes and the persisted thread context", async ({ page }) => {
  await mockApi(page, "**/api/admin/jobs?*", {
    jobs: [
      {
        ticketId: "ticket-answered",
        title: "How does the deploy fallback work?",
        source: "gchat",
        status: "answered",
        runStatus: "answered",
        sessionStatus: "completed",
        classification: "unknown",
        targetRepo: "acme/platform",
        sessionId: "session-answered",
        createdAt: "2026-04-20T10:00:00.000Z",
      },
    ],
    totalCount: 1,
    stats: { total: 1, running: 0, completed: 1, failed: 0 },
  });
  await mockApi(page, "**/api/admin/jobs/ticket-answered/detail", {
    ticket: {
      id: "ticket-answered",
      title: "How does the deploy fallback work?",
      description: "I want to understand the current behavior.",
      source: "gchat",
      createdAt: "2026-04-20T10:00:00.000Z",
      classification: "unknown",
      replyMetadata: {
        thread_context_source: "stored_snapshot",
      },
      thread: [
        {
          author: "Karan",
          body: "How does the deploy fallback work?",
          timestamp: "2026-04-20T10:00:00.000Z",
        },
        {
          author: "Karan",
          body: "I also attached the current logs.\n[Attachment: deploy.log (text/plain)]",
          timestamp: "2026-04-20T10:01:00.000Z",
        },
      ],
    },
    runs: [
      {
        id: "run-answered",
        ticketId: "ticket-answered",
        status: "answered",
        targetRepo: "acme/platform",
        branchName: "ticket-to-pr/deploy-fallback",
      },
    ],
    sessions: [
      {
        id: "session-answered",
        ticketId: "ticket-answered",
        agentBackend: "codex",
        pipelineSummary: { stages: [] },
        result: {
          response: "The fallback uses the deploy health check first, then falls back to the last successful artifact when the health check fails.",
        },
      },
    ],
    runProjections: {
      "run-answered": {
        timeline: [],
        artifacts: [],
      },
    },
  });
  await mockSse(page, "**/api/admin/tickets/ticket-answered/stream", [
    { type: "done", seq: -1 },
  ]);

  await page.goto("/admin/jobs/");
  await page.getByText("How does the deploy fallback work?").click();

  await expect(page.locator(".status-pill").getByText("Answered", { exact: true })).toBeVisible();
  await expect(page.getByText("Answered — no PR needed")).toBeVisible();
  await expect(page.getByTestId("ticket-thread")).toContainText("deploy.log");
  await expect(page.locator(".detail-meta").getByText("Stored snapshot fallback", { exact: true })).toBeVisible();
  await expect(page.getByTestId("job-transcript")).toContainText("Final result");
  await expect(page.getByTestId("job-transcript")).toContainText("last successful artifact");
});

test("renders structured live codex events as a readable transcript", async ({ page }) => {
  await mockApi(page, "**/api/admin/jobs?*", {
    jobs: [
      {
        ticketId: "ticket-4",
        title: "Inspect runtime logs",
        source: "slack",
        status: "running",
        runStatus: "running",
        sessionStatus: "running",
        classification: "bug",
        targetRepo: "acme/runtime",
        sessionId: "session-4",
        createdAt: "2026-04-20T10:00:00.000Z",
      },
    ],
    totalCount: 1,
    stats: { total: 1, running: 1, completed: 0, failed: 0 },
  });
  await mockApi(page, "**/api/admin/jobs/ticket-4/detail", {
    ticket: {
      id: "ticket-4",
      title: "Inspect runtime logs",
      description: "Investigate the stream output formatting.",
      source: "slack",
      createdAt: "2026-04-20T10:00:00.000Z",
      classification: "bug",
    },
    runs: [
      {
        id: "run-4",
        ticketId: "ticket-4",
        status: "running",
        targetRepo: "acme/runtime",
        branchName: "ticket-to-pr/runtime-logs",
      },
    ],
    sessions: [
      {
        id: "session-4",
        ticketId: "ticket-4",
        agentBackend: "codex",
        prompt: "Inspect the runtime logs and explain what the failing command means.",
        pipelineSummary: { stages: [] },
        result: null,
      },
    ],
    runProjections: {},
  });
  await mockSse(page, "**/api/admin/tickets/ticket-4/stream", [
    {
      type: "codex_event",
      seq: 1,
      timestamp: 1,
      eventName: "codex.command.started",
      eventPayload: {
        command: "codex exec \"$prompt\" --cd /workspace --json",
      },
    },
    {
      type: "codex_event",
      seq: 2,
      timestamp: 2,
      eventName: "item.started",
      eventPayload: {
        item: {
          id: "item_1",
          type: "command_execution",
          command: "python verify.py",
          status: "in_progress",
        },
      },
    },
    {
      type: "codex_event",
      seq: 3,
      timestamp: 3,
      eventName: "item.completed",
      eventPayload: {
        item: {
          id: "item_1",
          type: "command_execution",
          command: "python verify.py",
          aggregated_output: "first line\nsecond line",
          exit_code: 0,
          status: "completed",
        },
      },
    },
    {
      type: "codex_event",
      seq: 4,
      timestamp: 4,
      eventName: "item.completed",
      eventPayload: {
        item: {
          id: "item_2",
          type: "agent_message",
          text: "The verification script passed, and both log lines are now visible in the transcript.",
          status: "completed",
        },
      },
    },
    { type: "done", seq: 5 },
  ]);

  await page.goto("/admin/jobs/");
  await page.getByText("Inspect runtime logs").click();

  await expect(page.getByTestId("job-transcript")).toContainText("Prompt");
  await expect(page.getByTestId("job-transcript")).toContainText("Inspect the runtime logs");
  await expect(page.getByTestId("job-transcript")).toContainText("codex exec \"$prompt\" --cd /workspace --json");
  await expect(page.getByTestId("job-transcript")).toContainText("python verify.py");
  await expect(page.getByTestId("job-transcript")).toContainText("first line");
  await expect(page.getByTestId("job-transcript")).toContainText("second line");
  await expect(page.getByTestId("job-transcript")).toContainText("The verification script passed");
});
