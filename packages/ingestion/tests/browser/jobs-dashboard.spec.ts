import { expect, test } from "@playwright/test";

import { mockApi } from "../support/mocks.js";

test("renders a transcript-first observability view on the jobs detail page", async ({ page }) => {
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
        prompt: "Investigate the flaky build, explain what is happening, and fix it if code changes are needed.",
        pipelineSummary: { stages: [] },
        result: { response: "Fixed the flaky build and opened a PR." },
      },
    ],
    runProjections: {
      "run-1": {
        timeline: [],
        commands: [],
        artifacts: [],
        transcript: [
          {
            id: "launch:0",
            sequence: 0,
            createdAt: "2026-04-20T10:01:00.000Z",
            kind: "system",
            label: "Launch",
            body: "codex exec \"$prompt\" --cd /workspace --json",
          },
          {
            id: "command:item_1",
            sequence: 1,
            createdAt: "2026-04-20T10:01:10.000Z",
            kind: "command",
            label: "Bash",
            command: "git status --short",
            output: " M src/build.ts",
            status: "completed",
            exitCode: 0,
          },
          {
            id: "mcp:item_2",
            sequence: 2,
            createdAt: "2026-04-20T10:01:16.000Z",
            kind: "mcp",
            label: "MCP",
            toolName: "openai-docs.search",
            body: "Docs result",
            status: "completed",
          },
          {
            id: "assistant:item_3",
            sequence: 3,
            createdAt: "2026-04-20T10:01:22.000Z",
            kind: "assistant",
            label: "Codex",
            body: "I found the flaky step and updated the build command.",
          },
        ],
      },
    },
  });

  await page.goto("/admin/jobs/");
  await expect(page.getByRole("link", { name: "Sessions" })).toHaveCount(0);
  await page.getByText("Fix flaky build").click();

  await expect(page.getByTestId("job-transcript")).toBeVisible();
  await expect(page.getByTestId("job-transcript")).toContainText("Prompt");
  await expect(page.getByTestId("job-transcript")).toContainText("Investigate the flaky build");
  await expect(page.getByTestId("job-transcript")).toContainText("codex exec \"$prompt\" --cd /workspace --json");
  await expect(page.getByTestId("job-transcript")).toContainText("git status --short");
  await expect(page.getByTestId("job-transcript")).toContainText("Docs result");
  await expect(page.getByTestId("job-transcript")).toContainText("I found the flaky step and updated the build command.");
  await expect(page.getByTestId("job-transcript")).toContainText("Final result");
  await expect(page.getByTestId("job-transcript")).toContainText("Fixed the flaky build and opened a PR.");
  await expect(page.getByText("Run Explorer")).toHaveCount(0);
  await expect(page.getByText(/^Timeline \(/)).toHaveCount(0);
  await expect(page.getByText(/^Commands \(/)).toHaveCount(0);
  await expect(page.getByText(/^Artifacts \(/)).toHaveCount(0);
});
