type RunEvent = {
  sequence: number;
  name?: string;
  eventType?: string;
  event_type?: string;
  createdAt?: string | null;
  created_at?: string | null;
  eventFamily?: string | null;
  event_family?: string | null;
  sessionId?: string | null;
  session_id?: string | null;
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

type RunCommand = {
  id: string;
  sequence: number;
  source: "launch" | "command_execution";
  label: string;
  command: string;
  status: string;
  exitCode: number | null;
  output: string | null;
  outputPreview: string | null;
};

type TranscriptEntry = {
  id: string;
  sequence: number;
  createdAt: string | null;
  kind: "system" | "command" | "assistant" | "mcp" | "tool" | "stderr" | "raw";
  label: string;
  body: string | null;
  command: string | null;
  toolName: string | null;
  status: string | null;
  exitCode: number | null;
  output: string | null;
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
      family: event.eventFamily ?? event.event_family ?? "unknown",
      createdAt: event.createdAt ?? event.created_at ?? null,
      sessionId: event.sessionId ?? event.session_id ?? null,
      summary: summarizeEvent(event),
      payload: event.payload ?? {},
    })),
    commands: buildCommands(orderedEvents),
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
    transcript: buildTranscript(orderedEvents),
  };
}

function buildTranscript(events: RunEvent[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const toolEntries = new Map<string, TranscriptEntry>();

  for (const event of events) {
    const eventName = event.name ?? event.eventType ?? event.event_type ?? "unknown";
    const payload = asObject(event.payload);
    const createdAt = event.createdAt ?? event.created_at ?? null;

    if (eventName === "codex.command.started") {
      const command = asNonEmptyString(payload?.command);
      if (command) {
        entries.push({
          id: `launch:${event.sequence}`,
          sequence: event.sequence,
          createdAt,
          kind: "system",
          label: "Launch",
          body: command,
          command: null,
          toolName: null,
          status: null,
          exitCode: null,
          output: null,
        });
      }
      continue;
    }

    if (eventName === "thread.started") {
      const threadId = asNonEmptyString(payload?.thread_id);
      entries.push({
        id: `thread:${event.sequence}`,
        sequence: event.sequence,
        createdAt,
        kind: "system",
        label: "Thread",
        body: threadId ? `Codex thread started (${threadId})` : "Codex thread started",
        command: null,
        toolName: null,
        status: null,
        exitCode: null,
        output: null,
      });
      continue;
    }

    if (eventName === "turn.started" || eventName === "turn.completed") {
      entries.push({
        id: `turn:${event.sequence}`,
        sequence: event.sequence,
        createdAt,
        kind: "system",
        label: "Turn",
        body: eventName === "turn.started" ? "Turn started" : "Turn completed",
        command: null,
        toolName: null,
        status: null,
        exitCode: null,
        output: null,
      });
      continue;
    }

    if (eventName === "stderr.line" || eventName === "stdout.line") {
      const text = asNonEmptyString(payload?.text);
      if (!text) {
        continue;
      }
      entries.push({
        id: `${eventName}:${event.sequence}`,
        sequence: event.sequence,
        createdAt,
        kind: eventName === "stderr.line" ? "stderr" : "raw",
        label: eventName === "stderr.line" ? "stderr" : "stdout",
        body: text,
        command: null,
        toolName: null,
        status: null,
        exitCode: null,
        output: null,
      });
      continue;
    }

    if (eventName === "result.file.detected" || eventName === "codex.process.terminated_after_result" || eventName === "codex.exit") {
      entries.push({
        id: `${eventName}:${event.sequence}`,
        sequence: event.sequence,
        createdAt,
        kind: "system",
        label: "Runtime",
        body: summarizeEvent(event),
        command: null,
        toolName: null,
        status: null,
        exitCode: null,
        output: null,
      });
      continue;
    }

    if (eventName !== "item.started" && eventName !== "item.completed") {
      continue;
    }

    const item = asObject(payload?.item);
    if (!item) {
      continue;
    }

    const itemId = asNonEmptyString(item.id) ?? `item:${event.sequence}`;
    const itemType = asNonEmptyString(item.type) ?? "tool";

    if (itemType === "agent_message" && eventName === "item.completed") {
      const text = asNonEmptyString(item.text);
      if (!text) {
        continue;
      }
      entries.push({
        id: `assistant:${itemId}`,
        sequence: event.sequence,
        createdAt,
        kind: "assistant",
        label: "Codex",
        body: text,
        command: null,
        toolName: null,
        status: asNonEmptyString(item.status),
        exitCode: null,
        output: null,
      });
      continue;
    }

    const existing = toolEntries.get(itemId);
    const next = buildToolTranscriptEntry({
      eventSequence: event.sequence,
      createdAt,
      itemId,
      itemType,
      item,
      existing,
    });
    if (!next) {
      continue;
    }
    if (!existing) {
      entries.push(next);
      toolEntries.set(itemId, next);
      continue;
    }
    Object.assign(existing, next);
  }

  return entries.sort((left, right) => left.sequence - right.sequence);
}

function buildToolTranscriptEntry(input: {
  eventSequence: number;
  createdAt: string | null;
  itemId: string;
  itemType: string;
  item: Record<string, any>;
  existing: TranscriptEntry | undefined;
}): TranscriptEntry | null {
  const { eventSequence, createdAt, itemId, itemType, item, existing } = input;

  if (itemType === "command_execution") {
    const command = asNonEmptyString(item.command);
    if (!command) {
      return existing ?? null;
    }
    return {
      id: `command:${itemId}`,
      sequence: existing?.sequence ?? eventSequence,
      createdAt: existing?.createdAt ?? createdAt,
      kind: "command",
      label: "Bash",
      body: null,
      command,
      toolName: null,
      status: asNonEmptyString(item.status) ?? existing?.status ?? null,
      exitCode: typeof item.exit_code === "number" ? item.exit_code : (existing?.exitCode ?? null),
      output: asNonEmptyString(item.aggregated_output) ?? existing?.output ?? null,
    };
  }

  if (itemType === "mcp_tool_call") {
    const server = asNonEmptyString(item.server);
    const tool = asNonEmptyString(item.tool);
    const toolName = [server, tool].filter(Boolean).join(".");
    const body = formatMcpResult(item.result) ?? asNonEmptyString(item.error) ?? existing?.body ?? null;
    return {
      id: `tool:${itemId}`,
      sequence: existing?.sequence ?? eventSequence,
      createdAt: existing?.createdAt ?? createdAt,
      kind: "mcp",
      label: "MCP",
      body,
      command: null,
      toolName: toolName || existing?.toolName || null,
      status: asNonEmptyString(item.status) ?? existing?.status ?? null,
      exitCode: null,
      output: null,
    };
  }

  const body =
    asNonEmptyString(item.path)
    ?? asNonEmptyString(item.url)
    ?? asNonEmptyString(item.text)
    ?? existing?.body
    ?? summarizeGenericTool(itemType, item);

  return {
    id: `tool:${itemId}`,
    sequence: existing?.sequence ?? eventSequence,
    createdAt: existing?.createdAt ?? createdAt,
    kind: "tool",
    label: capitalize(itemType.replaceAll("_", " ")),
    body,
    command: null,
    toolName: null,
    status: asNonEmptyString(item.status) ?? existing?.status ?? null,
    exitCode: typeof item.exit_code === "number" ? item.exit_code : null,
    output: asNonEmptyString(item.aggregated_output) ?? existing?.output ?? null,
  };
}

function summarizeGenericTool(itemType: string, item: Record<string, any>): string | null {
  if (itemType === "read") {
    return asNonEmptyString(item.path) ? `Read ${item.path}` : "Read file";
  }
  if (itemType === "write") {
    return asNonEmptyString(item.path) ? `Wrote ${item.path}` : "Wrote file";
  }
  if (itemType === "edit") {
    return asNonEmptyString(item.path) ? `Edited ${item.path}` : "Edited file";
  }
  if (itemType === "web_fetch") {
    return asNonEmptyString(item.url) ? `Fetched ${item.url}` : "Fetched web content";
  }
  return null;
}

function formatMcpResult(value: unknown): string | null {
  const payload = asObject(value);
  if (!payload) {
    return null;
  }

  const structured = asObject(payload.structured_content ?? payload.structuredContent);
  if (structured) {
    for (const candidate of Object.values(structured)) {
      const text = stringifyResultValue(candidate);
      if (text) {
        return text;
      }
    }
  }

  const content = Array.isArray(payload.content) ? payload.content : null;
  if (content) {
    const textParts = content
      .map((part) => {
        const record = asObject(part);
        if (!record) {
          return null;
        }
        return asNonEmptyString(record.text) ?? stringifyResultValue(record);
      })
      .filter((part): part is string => !!part);
    if (textParts.length > 0) {
      return textParts.join("\n");
    }
  }

  return stringifyResultValue(payload);
}

function stringifyResultValue(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value && typeof value === "object") {
    return JSON.stringify(value, null, 2);
  }
  return null;
}

function buildCommands(events: RunEvent[]): RunCommand[] {
  const commands = new Map<string, RunCommand>();

  for (const event of events) {
    const eventName = event.name ?? event.eventType ?? event.event_type ?? "unknown";
    const payload = asObject(event.payload);
    if (!payload) {
      continue;
    }

    if (eventName === "codex.command.started") {
      const command = asNonEmptyString(payload.command);
      if (!command) {
        continue;
      }

      const id = `launch:${event.sequence}`;
      commands.set(id, {
        id,
        sequence: event.sequence,
        source: "launch",
        label: "Codex Launch",
        command,
        status: "started",
        exitCode: null,
        output: null,
        outputPreview: null,
      });
      continue;
    }

    if (eventName !== "item.started" && eventName !== "item.completed") {
      continue;
    }

    const item = asObject(payload.item);
    if (!item || item.type !== "command_execution") {
      continue;
    }

    const itemId = asNonEmptyString(item.id) ?? `item:${event.sequence}`;
    const existing = commands.get(itemId);
    const command = asNonEmptyString(item.command);
    const next: RunCommand = {
      id: itemId,
      sequence: existing?.sequence ?? event.sequence,
      source: "command_execution",
      label: "Bash",
      command: command ?? existing?.command ?? "",
      status: asNonEmptyString(item.status) ?? existing?.status ?? "unknown",
      exitCode: typeof item.exit_code === "number" ? item.exit_code : (existing?.exitCode ?? null),
      output: asNonEmptyString(item.aggregated_output) ?? existing?.output ?? null,
      outputPreview: buildOutputPreview(item, existing?.outputPreview ?? null),
    };

    if (next.command) {
      commands.set(itemId, next);
    }
  }

  return [...commands.values()].sort((left, right) => left.sequence - right.sequence);
}

function buildOutputPreview(
  item: Record<string, unknown>,
  fallback: string | null,
): string | null {
  const output = asNonEmptyString(item.aggregated_output);
  if (output) {
    return output.length > 500 ? `${output.slice(0, 500)}...` : output;
  }

  if (typeof item.exit_code === "number" && item.exit_code !== 0) {
    return `(exit code ${item.exit_code})`;
  }

  return fallback;
}

function summarizeEvent(event: RunEvent): string {
  const eventName = event.name ?? event.eventType ?? event.event_type ?? "unknown";
  const payload = asObject(event.payload);

  switch (eventName) {
    case "codex.command.started": {
      const command = asNonEmptyString(payload?.command);
      return command ? `Codex launch: ${command}` : "Codex launch started";
    }
    case "thread.started": {
      const threadId = asNonEmptyString(payload?.thread_id);
      return threadId ? `Codex thread started (${threadId})` : "Codex thread started";
    }
    case "turn.started": {
      const turnId = asNonEmptyString(payload?.turn_id);
      return turnId ? `Turn started (${turnId})` : "Turn started";
    }
    case "turn.completed":
      return "Turn completed";
    case "item.started":
    case "item.completed":
      return summarizeItemEvent(payload, eventName);
    default:
      return eventName;
  }
}

function summarizeItemEvent(
  payload: Record<string, any> | null,
  eventName: string,
): string {
  const item = asObject(payload?.item);
  if (!item) {
    return eventName;
  }
  const itemType = asNonEmptyString(item.type);

  if (itemType === "command_execution") {
    const command = asNonEmptyString(item.command);
    const verb = eventName === "item.started" ? "Running" : "Ran";
    return command ? `${verb} ${command}` : `${verb} shell command`;
  }

  if (itemType === "read") {
    const path = asNonEmptyString(item.path);
    return path ? `Read ${path}` : "Read file";
  }

  if (itemType === "write") {
    const path = asNonEmptyString(item.path);
    return path ? `Wrote ${path}` : "Wrote file";
  }

  if (itemType === "edit") {
    const path = asNonEmptyString(item.path);
    return path ? `Edited ${path}` : "Edited file";
  }

  if (itemType === "web_fetch") {
    const url = asNonEmptyString(item.url);
    return url ? `Fetched ${url}` : "Fetched web content";
  }

  return itemType ? `${capitalize(itemType)} tool event` : eventName;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function asObject(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
