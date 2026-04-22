import type { ThreadMessage } from "../types.js";

export function latestHumanReplyBody(
  thread: ThreadMessage[] | null | undefined,
  fallback: string,
): string {
  if (!Array.isArray(thread) || thread.length === 0) {
    return fallback;
  }

  for (let index = thread.length - 1; index >= 0; index -= 1) {
    const message = thread[index];
    if (message?.isAgent) {
      continue;
    }
    const body = message?.body?.trim();
    if (body) {
      return body;
    }
  }

  return fallback;
}

export function firstMeaningfulThreadMessage(
  thread: ThreadMessage[] | null | undefined,
): ThreadMessage | null {
  if (!Array.isArray(thread)) {
    return null;
  }

  for (const message of thread) {
    const body = message?.body?.trim();
    if (body) {
      return {
        author: message.author,
        body,
        timestamp: message.timestamp,
        isAgent: message.isAgent,
      };
    }
  }

  return null;
}

export function sourceCreatedAtOrNow(value: string | undefined): Date {
  if (!value) {
    return new Date();
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}
