import { describe, expect, it } from "vitest";

import { agentRuns, agentSessions } from "./schema";

describe("phase-1 runtime schema", () => {
  it("exposes runtime linkage columns with durable names", () => {
    expect(agentRuns.runtimeSpecId.name).toBe("runtime_spec_id");
    expect(agentRuns.sessionId.name).toBe("session_id");
    expect(agentSessions.codexThreadId.name).toBe("codex_thread_id");
    expect(agentSessions.lastEventSequence.name).toBe("last_event_sequence");
  });
});
