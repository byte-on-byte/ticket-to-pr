import { describe, expect, it } from "vitest";

import { projectRunDetail } from "./run-projections.js";

describe("projectRunDetail", () => {
  it("builds a timeline and artifact list from durable runtime data", () => {
    const detail = projectRunDetail({
      events: [
        { sequence: 1, name: "thread.started", payload: {} },
        { sequence: 2, name: "turn.started", payload: { turn_id: "t1" } },
      ],
      artifacts: [
        {
          artifactKey: "codex-output",
          artifactType: "transcript",
          path: "/tmp/codex-output.jsonl",
        },
      ],
    });

    expect(detail.timeline).toHaveLength(2);
    expect(detail.timeline[1].label).toContain("turn.started");
    expect(detail.artifacts).toEqual([
      {
        key: "codex-output",
        kind: "transcript",
        path: "/tmp/codex-output.jsonl",
      },
    ]);
  });
});
