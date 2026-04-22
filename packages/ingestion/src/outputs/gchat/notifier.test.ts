import { describe, expect, it, vi } from "vitest";

import { GChatNotifierChannel } from "./notifier.js";

describe("GChatNotifierChannel", () => {
  it("delivers answered responses without wrapping the agent-authored markdown", async () => {
    const postThreadReply = vi.fn().mockResolvedValue(undefined);
    const channel = new GChatNotifierChannel({} as any) as any;
    channel.ensureClient = vi.fn().mockResolvedValue({ postThreadReply });

    await channel.deliver({
      type: "answered",
      ticketId: "ticket-1",
      tenantId: "tenant-1",
      source: "gchat",
      classification: "unknown",
      agentResponse: "## Summary\nThe behavior is expected.\n\n## Technical Details (optional)\nThe fallback path uses the cached artifact.",
      replyMetadata: {
        gchat_space: "spaces/AAAA",
        gchat_thread: "spaces/AAAA/threads/BBBB",
      },
    });

    expect(postThreadReply).toHaveBeenCalledWith(
      "spaces/AAAA",
      "spaces/AAAA/threads/BBBB",
      "## Summary\nThe behavior is expected.\n\n## Technical Details (optional)\nThe fallback path uses the cached artifact.",
    );
  });

  it("delivers resolved responses without adding extra config preambles", async () => {
    const postThreadReply = vi.fn().mockResolvedValue(undefined);
    const channel = new GChatNotifierChannel({} as any) as any;
    channel.ensureClient = vi.fn().mockResolvedValue({ postThreadReply });

    await channel.deliver({
      type: "resolved",
      ticketId: "ticket-2",
      tenantId: "tenant-1",
      source: "gchat",
      classification: "config_issue",
      configResolution: "## Summary\nUpdate the webhook URL in Settings.\n\n## Technical Details (optional)\nThe stored endpoint is still pointing at the old ngrok tunnel.",
      replyMetadata: {
        gchat_space: "spaces/AAAA",
        gchat_thread: "spaces/AAAA/threads/CCCC",
      },
    });

    expect(postThreadReply).toHaveBeenCalledWith(
      "spaces/AAAA",
      "spaces/AAAA/threads/CCCC",
      "## Summary\nUpdate the webhook URL in Settings.\n\n## Technical Details (optional)\nThe stored endpoint is still pointing at the old ngrok tunnel.",
    );
  });
});
