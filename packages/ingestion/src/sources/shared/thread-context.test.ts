import { describe, expect, it } from "vitest";

import {
  firstMeaningfulThreadMessage,
  latestHumanReplyBody,
  sourceCreatedAtOrNow,
} from "./thread-context.js";

describe("thread-context helpers", () => {
  it("uses the latest human reply when agent messages are present", () => {
    const body = latestHumanReplyBody(
      [
        { author: "User", body: "Root issue", timestamp: "2026-04-21T10:00:00.000Z" },
        { author: "Agent", body: "Can you clarify?", timestamp: "2026-04-21T10:01:00.000Z", isAgent: true },
        { author: "User", body: "Here are the missing details", timestamp: "2026-04-21T10:02:00.000Z" },
      ],
      "fallback text",
    );

    expect(body).toBe("Here are the missing details");
  });

  it("returns the first non-empty thread message for ticket titles", () => {
    const message = firstMeaningfulThreadMessage([
      { author: "User", body: "  ", timestamp: "2026-04-21T10:00:00.000Z" },
      { author: "User", body: "Root issue", timestamp: "2026-04-21T10:00:01.000Z" },
    ]);

    expect(message).toEqual({
      author: "User",
      body: "Root issue",
      timestamp: "2026-04-21T10:00:01.000Z",
      isAgent: undefined,
    });
  });

  it("fails over to now when the source timestamp is invalid", () => {
    const createdAt = sourceCreatedAtOrNow("not-a-date");
    expect(createdAt).toBeInstanceOf(Date);
    expect(Number.isNaN(createdAt.getTime())).toBe(false);
  });
});
