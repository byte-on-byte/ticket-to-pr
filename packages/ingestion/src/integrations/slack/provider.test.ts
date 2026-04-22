import { describe, expect, it, vi } from "vitest";

import { SlackProvider } from "./provider.js";
import { SlackClient } from "../../sources/slack/client.js";

describe("SlackProvider", () => {
  it("reports when thread-history access is not available", async () => {
    const provider = new SlackProvider({} as any, {} as any);
    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({
        botToken: "xoxb-test-token",
        signingSecret: "signing-secret",
      }),
    };
    provider.setCredentialResolver(credentialResolver as any);

    const authTestSpy = vi
      .spyOn(SlackClient.prototype, "authTest")
      .mockResolvedValue({
        ok: true,
        team: "ByteOnByte",
        teamId: "T12345",
      });
    const channelAccessSpy = vi
      .spyOn(SlackClient.prototype, "checkChannelAccess")
      .mockResolvedValue({
        ok: false,
        error: "missing_scope",
      });

    const health = await provider.checkHealth("tenant-1");

    expect(health.healthy).toBe(true);
    expect(health.message).toContain("thread history reads need additional scopes");
    expect(health.details).toEqual(
      expect.objectContaining({
        team: "ByteOnByte",
        threadHistoryEnabled: false,
        threadAccessError: "missing_scope",
      }),
    );

    authTestSpy.mockRestore();
    channelAccessSpy.mockRestore();
  });
});
