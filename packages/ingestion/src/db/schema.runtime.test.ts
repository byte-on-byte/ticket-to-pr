import { readFileSync } from "node:fs";

import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  agentRuns,
  agentSessions,
  runtimeSpecs,
  tenantRuntimeProfiles,
  workflowEvents,
  workflowArtifacts,
} from "./schema";

describe("phase-1 runtime schema", () => {
  it("exposes runtime linkage columns with durable names", () => {
    expect(agentRuns.runtimeSpecId.name).toBe("runtime_spec_id");
    expect(agentRuns.sessionId.name).toBe("session_id");
    expect(agentSessions.codexThreadId.name).toBe("codex_thread_id");
    expect(agentSessions.lastEventSequence.name).toBe("last_event_sequence");
  });

  it("stores runtime profiles and specs as content snapshots", () => {
    expect(tenantRuntimeProfiles.content.name).toBe("content");
    expect(tenantRuntimeProfiles.description.name).toBe("description");
    expect(tenantRuntimeProfiles.isDefault.name).toBe("is_default");
    expect(runtimeSpecs.content.name).toBe("content");
    expect(runtimeSpecs.content.notNull).toBe(true);
    expect(runtimeSpecs.content.default).toBeUndefined();
    expect(runtimeSpecs.contentSha256.name).toBe("content_sha256");
    expect(runtimeSpecs.contentSha256.notNull).toBe(true);
    expect(runtimeSpecs.updatedAt).toBeUndefined();
    expect(workflowArtifacts.path.name).toBe("path");
    expect(workflowArtifacts.path.notNull).toBe(true);
    expect(workflowArtifacts.path.default).toBeUndefined();
  });

  it("publishes the phase-1 runtime request and artifact contract fields", () => {
    const agentExecute = JSON.parse(
      readFileSync(
        new URL("../../../shared/schemas/agent-execute.json", import.meta.url),
        "utf8",
      ),
    ) as { properties: Record<string, unknown>; required: string[] };
    const workflowArtifact = JSON.parse(
      readFileSync(
        new URL("../../../shared/schemas/workflow-artifact.json", import.meta.url),
        "utf8",
      ),
    ) as { properties: Record<string, unknown>; required: string[] };
    const runtimeSpec = JSON.parse(
      readFileSync(
        new URL("../../../shared/schemas/runtime-spec.json", import.meta.url),
        "utf8",
      ),
    ) as { properties: Record<string, unknown>; required: string[] };

    expect(agentExecute.required).toContain("runId");
    expect(agentExecute.properties.observabilityPolicy).toBeDefined();
    expect(agentExecute.properties.pluginBundleRefs).toBeDefined();
    expect(workflowArtifact.properties.path).toBeDefined();
    expect(workflowArtifact.required).toContain("path");
    expect(runtimeSpec.properties.model).toBeDefined();
    expect(runtimeSpec.properties.mcpServers).toBeDefined();
    expect(runtimeSpec.properties.runtimeTarget).toBeDefined();
    expect(runtimeSpec.required).toContain("model");
    expect(runtimeSpec.required).toContain("runtimeTarget");
  });

  it("enforces durable journal uniqueness invariants", () => {
    const workflowEventsConfig = getTableConfig(workflowEvents);
    const workflowArtifactsConfig = getTableConfig(workflowArtifacts);
    const eventRunSequence = workflowEventsConfig.indexes.find(
      (index) => index.config.name === "workflow_events_run_sequence_idx",
    );
    const artifactRunKey = workflowArtifactsConfig.indexes.find(
      (index) => index.config.name === "workflow_artifacts_run_artifact_key_idx",
    );

    expect(eventRunSequence?.config.unique).toBe(true);
    expect(eventRunSequence?.config.columns.map((column) => column.name)).toEqual([
      "run_id",
      "sequence",
    ]);
    expect(artifactRunKey?.config.unique).toBe(true);
    expect(artifactRunKey?.config.columns.map((column) => column.name)).toEqual([
      "run_id",
      "artifact_key",
    ]);
  });
});
