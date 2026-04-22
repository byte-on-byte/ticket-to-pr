import { describe, expect, it } from "vitest";

import { projectRunDetail } from "./run-projections.js";

describe("projectRunDetail", () => {
  it("builds a transcript alongside timeline, command list, and artifact list from durable runtime data", () => {
    const detail = projectRunDetail({
      events: [
        {
          sequence: 0,
          name: "codex.command.started",
          payload: { command: "codex exec \"$prompt\" --json" },
          createdAt: "2026-04-21T12:00:00.000Z",
          eventFamily: "launch",
          sessionId: "session-1",
        },
        {
          sequence: 1,
          name: "thread.started",
          payload: { thread_id: "thread-1" },
          createdAt: "2026-04-21T12:00:01.000Z",
          eventFamily: "thread",
          sessionId: "session-1",
        },
        {
          sequence: 2,
          name: "turn.started",
          payload: { turn_id: "t1" },
          createdAt: "2026-04-21T12:00:02.000Z",
          eventFamily: "turn",
          sessionId: "session-1",
        },
        {
          sequence: 3,
          name: "item.started",
          createdAt: "2026-04-21T12:00:03.000Z",
          eventFamily: "tool",
          sessionId: "session-1",
          payload: {
            item: {
              id: "item_1",
              type: "command_execution",
              command: "/bin/bash -lc 'npm test'",
              status: "in_progress",
            },
          },
        },
        {
          sequence: 4,
          name: "item.completed",
          createdAt: "2026-04-21T12:00:04.000Z",
          eventFamily: "tool",
          sessionId: "session-1",
          payload: {
            item: {
              id: "item_1",
              type: "command_execution",
              command: "/bin/bash -lc 'npm test'",
              aggregated_output: "ok\nall green",
              exit_code: 0,
              status: "completed",
            },
          },
        },
        {
          sequence: 5,
          name: "item.completed",
          createdAt: "2026-04-21T12:00:05.000Z",
          eventFamily: "tool",
          sessionId: "session-1",
          payload: {
            item: {
              id: "item_2",
              type: "read",
              status: "completed",
              path: "src/build.ts",
            },
          },
        },
        {
          sequence: 6,
          name: "item.completed",
          createdAt: "2026-04-21T12:00:06.000Z",
          eventFamily: "agent",
          sessionId: "session-1",
          payload: {
            item: {
              id: "item_3",
              type: "agent_message",
              text: "I found the flaky test and fixed it.",
              status: "completed",
            },
          },
        },
        {
          sequence: 7,
          name: "item.completed",
          createdAt: "2026-04-21T12:00:07.000Z",
          eventFamily: "tool",
          sessionId: "session-1",
          payload: {
            item: {
              id: "item_4",
              type: "mcp_tool_call",
              server: "openai-docs",
              tool: "search",
              arguments: { query: "retry flaky test" },
              result: {
                content: [
                  { type: "text", text: "Docs result" },
                ],
              },
              status: "completed",
            },
          },
        },
      ],
      artifacts: [
        {
          artifactKey: "codex-output",
          artifactType: "transcript",
          path: "/tmp/codex-output.jsonl",
        },
      ],
    });

    expect(detail.timeline).toHaveLength(8);
    expect(detail.timeline[1]).toEqual(
      expect.objectContaining({
        id: 1,
        label: "thread.started",
        family: "thread",
        sessionId: "session-1",
        createdAt: "2026-04-21T12:00:01.000Z",
        summary: "Codex thread started (thread-1)",
      }),
    );
    expect(detail.timeline[5]).toEqual(
      expect.objectContaining({
        id: 5,
        label: "item.completed",
        family: "tool",
        summary: "Read src/build.ts",
      }),
    );
    expect(detail.commands).toEqual([
      {
        id: "launch:0",
        sequence: 0,
        source: "launch",
        label: "Codex Launch",
        command: "codex exec \"$prompt\" --json",
        status: "started",
        exitCode: null,
        output: null,
        outputPreview: null,
      },
      {
        id: "item_1",
        sequence: 3,
        source: "command_execution",
        label: "Bash",
        command: "/bin/bash -lc 'npm test'",
        status: "completed",
        exitCode: 0,
        output: "ok\nall green",
        outputPreview: "ok\nall green",
      },
    ]);
    expect(detail.artifacts).toEqual([
      {
        key: "codex-output",
        kind: "transcript",
        path: "/tmp/codex-output.jsonl",
      },
    ]);
    expect(detail.transcript).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "launch:0",
        kind: "system",
        label: "Launch",
        body: "codex exec \"$prompt\" --json",
      }),
      expect.objectContaining({
        id: "command:item_1",
        kind: "command",
        label: "Bash",
        command: "/bin/bash -lc 'npm test'",
        output: "ok\nall green",
        status: "completed",
        exitCode: 0,
      }),
      expect.objectContaining({
        id: "assistant:item_3",
        kind: "assistant",
        label: "Codex",
        body: "I found the flaky test and fixed it.",
      }),
      expect.objectContaining({
        id: "tool:item_4",
        kind: "mcp",
        label: "MCP",
        toolName: "openai-docs.search",
        body: "Docs result",
        status: "completed",
      }),
    ]));
  });
});
