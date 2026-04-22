import type { OutputPayload } from "../outputs/types.js";
import type { ThreadMessage } from "../sources/types.js";

export function buildAgentThreadMessageFromPayload(
  payload: OutputPayload,
  options: {
    author: string;
    deliveredAt: string;
  },
): ThreadMessage | null {
  const body = buildAgentThreadBody(payload);
  if (!body) {
    return null;
  }

  return {
    author: options.author,
    body,
    timestamp: options.deliveredAt,
    isAgent: true,
  };
}

export function buildAgentThreadMessageFromSession(options: {
  sessionResult: unknown;
  sessionStatus?: string | null;
  sessionError?: string | null;
  author?: string | null;
  deliveredAt?: string | null;
}): ThreadMessage | null {
  const result = asRecord(options.sessionResult);
  if (!result) {
    return null;
  }

  const successfulChannels = Array.isArray(result.deliverySuccessfulChannels)
    ? result.deliverySuccessfulChannels
    : [];
  if (successfulChannels.length === 0) {
    return null;
  }

  const payload: OutputPayload = {
    type: inferOutputType(result, options.sessionStatus),
    ticketId: "",
    tenantId: "",
    source: "",
    classification: "unknown",
    agentResponse: asString(result.response) ?? undefined,
    configResolution: asString(result.configResolution) ?? undefined,
    agentQuestion: asString(result.question) ?? undefined,
    prUrl: asString(result.prUrl) ?? undefined,
    prUrls: asStringRecord(result.prUrls) ?? undefined,
    failureReason:
      asString(result.failureReason) ??
      asString(result.error) ??
      options.sessionError ??
      undefined,
  };

  return buildAgentThreadMessageFromPayload(payload, {
    author: options.author ?? "Agent",
    deliveredAt: options.deliveredAt ?? new Date().toISOString(),
  });
}

function buildAgentThreadBody(payload: OutputPayload): string | null {
  switch (payload.type) {
    case "answered":
    case "resolved":
      return payload.agentResponse ?? payload.configResolution ?? null;
    case "needs_input":
      return payload.agentQuestion
        ? `Question for user:\n${payload.agentQuestion}`
        : null;
    case "pr_created":
    case "pr_updated": {
      const links = collectPrLinks(payload);
      if (links.length === 0) {
        return payload.type === "pr_updated"
          ? "Updated the existing PR."
          : "Opened a draft PR.";
      }
      const heading = payload.type === "pr_updated"
        ? "Updated the existing PR:"
        : "Opened a draft PR:";
      return [heading, ...links].join("\n");
    }
    case "failed":
      return payload.failureReason
        ? `I wasn't able to resolve this automatically: ${payload.failureReason}`
        : "I wasn't able to resolve this automatically.";
    case "needs_human":
      return "I investigated this but it still needs human review.";
    default:
      return null;
  }
}

function collectPrLinks(payload: OutputPayload): string[] {
  if (payload.prUrls && Object.keys(payload.prUrls).length > 0) {
    return Object.entries(payload.prUrls).map(([repo, url]) => `${repo}: ${url}`);
  }
  if (payload.prUrl) {
    return [payload.prUrl];
  }
  return [];
}

function inferOutputType(result: Record<string, unknown>, sessionStatus?: string | null): OutputPayload["type"] {
  if (asString(result.question)) {
    return "needs_input";
  }
  if (asString(result.response) || asString(result.configResolution)) {
    return sessionStatus === "failed" ? "failed" : "answered";
  }
  if (asString(result.prUrl) || asStringRecord(result.prUrls)) {
    return "pr_created";
  }
  if (sessionStatus === "failed") {
    return "failed";
  }
  return "answered";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asStringRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return null;
  }
  if (entries.some(([, entry]) => typeof entry !== "string")) {
    return null;
  }
  return Object.fromEntries(entries) as Record<string, string>;
}
