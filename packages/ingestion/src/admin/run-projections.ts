type RunEvent = {
  sequence: number;
  name?: string;
  eventType?: string;
  event_type?: string;
  payload?: unknown;
};

type RunArtifact = {
  artifactKey?: string;
  artifact_key?: string;
  artifactKind?: string;
  artifact_kind?: string;
  artifactType?: string;
  artifact_type?: string;
  path: string;
};

export function projectRunDetail(input: {
  events: RunEvent[];
  artifacts: RunArtifact[];
}) {
  const orderedEvents = [...input.events].sort((left, right) => left.sequence - right.sequence);

  return {
    timeline: orderedEvents.map((event) => ({
      id: event.sequence,
      label: event.name ?? event.eventType ?? event.event_type ?? "unknown",
      payload: event.payload ?? {},
    })),
    artifacts: input.artifacts.map((artifact) => ({
      key: artifact.artifactKey ?? artifact.artifact_key ?? "unknown",
      kind:
        artifact.artifactKind ??
        artifact.artifact_kind ??
        artifact.artifactType ??
        artifact.artifact_type ??
        "unknown",
      path: artifact.path,
    })),
  };
}
