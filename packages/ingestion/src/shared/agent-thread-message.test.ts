import { describe, expect, it } from "vitest";

import {
  buildAgentThreadMessageFromPayload,
  buildAgentThreadMessageFromSession,
} from "./agent-thread-message.js";

describe("agent thread message helpers", () => {
  it("builds a canonical answered message from an output payload", () => {
    expect(
      buildAgentThreadMessageFromPayload(
        {
          type: "answered",
          ticketId: "ticket-1",
          tenantId: "tenant-1",
          source: "gchat",
          classification: "unknown",
          agentResponse: "The CTA opens the modal through WaitlistContext.",
        },
        {
          author: "codex",
          deliveredAt: "2026-04-21T10:05:00.000Z",
        },
      ),
    ).toEqual({
      author: "codex",
      body: "The CTA opens the modal through WaitlistContext.",
      timestamp: "2026-04-21T10:05:00.000Z",
      isAgent: true,
    });
  });

  it("reconstructs a delivered agent reply from session state", () => {
    expect(
      buildAgentThreadMessageFromSession({
        sessionStatus: "completed",
        sessionResult: {
          response: "The modal state is managed in WaitlistContext.",
          deliverySuccessfulChannels: ["gchat-notifier"],
        },
        author: "codex",
        deliveredAt: "2026-04-21T10:06:00.000Z",
      }),
    ).toEqual({
      author: "codex",
      body: "The modal state is managed in WaitlistContext.",
      timestamp: "2026-04-21T10:06:00.000Z",
      isAgent: true,
    });
  });

  it("returns null when the session never delivered a reply", () => {
    expect(
      buildAgentThreadMessageFromSession({
        sessionStatus: "completed",
        sessionResult: {
          response: "Invisible to the user.",
          deliverySuccessfulChannels: [],
        },
        author: "codex",
        deliveredAt: "2026-04-21T10:07:00.000Z",
      }),
    ).toBeNull();
  });
});
