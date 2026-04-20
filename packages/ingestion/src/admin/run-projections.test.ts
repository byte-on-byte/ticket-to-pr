import { describe, expect, it } from "vitest";

import { projectRunDetail } from "./run-projections.js";

describe("projectRunDetail", () => {
  it("builds a timeline from ordered events", () => {
    const detail = projectRunDetail({
      events: [
        { sequence: 1, name: "thread.started", payload: {} },
        { sequence: 2, name: "turn.started", payload: { turn_id: "t1" } },
      ],
      artifacts: [],
    });

    expect(detail.timeline).toHaveLength(2);
    expect(detail.timeline[1].label).toContain("turn.started");
  });
});
