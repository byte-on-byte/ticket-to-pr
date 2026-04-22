import { describe, expect, it, vi } from "vitest";

import { SlackNotifierChannel } from "./notifier.js";

describe("SlackNotifierChannel", () => {
  it("delivers answered responses without wrapping the agent-authored markdown", async () => {
    const postMessage = vi.fn().mockResolvedValue(undefined);
    const channel = new SlackNotifierChannel({} as any) as any;
    channel.ensureClient = vi.fn().mockResolvedValue({ postMessage });

    await channel.deliver({
      type: "answered",
      ticketId: "ticket-1",
      tenantId: "tenant-1",
      source: "slack",
      classification: "unknown",
      agentResponse: "## Summary\nIt is working as designed.\n\n## Technical Details (optional)\nThe value comes from runtime config.",
      replyMetadata: {
        slack_channel: "C123",
        slack_thread_ts: "1710000000.000100",
      },
    });

    expect(postMessage).toHaveBeenCalledWith(
      "C123",
      "## Summary\nIt is working as designed.\n\n## Technical Details (optional)\nThe value comes from runtime config.",
      "1710000000.000100",
    );
  });

  it("delivers resolved responses without adding extra config preambles", async () => {
    const postMessage = vi.fn().mockResolvedValue(undefined);
    const channel = new SlackNotifierChannel({} as any) as any;
    channel.ensureClient = vi.fn().mockResolvedValue({ postMessage });

    await channel.deliver({
      type: "resolved",
      ticketId: "ticket-2",
      tenantId: "tenant-1",
      source: "slack",
      classification: "config_issue",
      configResolution: "## Summary\nReconnect the GitHub app from Settings.\n\n## Technical Details (optional)\nThe installation token is missing for this tenant.",
      replyMetadata: {
        slack_channel: "C123",
        slack_thread_ts: "1710000000.000101",
      },
    });

    expect(postMessage).toHaveBeenCalledWith(
      "C123",
      "## Summary\nReconnect the GitHub app from Settings.\n\n## Technical Details (optional)\nThe installation token is missing for this tenant.",
      "1710000000.000101",
    );
  });
});
