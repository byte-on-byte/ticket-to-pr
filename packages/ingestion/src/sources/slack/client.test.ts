import { describe, it, expect, vi, afterEach } from "vitest";
import { SlackClient } from "./client.js";

describe("SlackClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("postMessage", () => {
    it("posts a message to a channel", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true }),
      });
      vi.stubGlobal("fetch", mockFetch);

      const client = new SlackClient("xoxb-test-token");
      await client.postMessage("C12345", "Hello!", "1700000000.000001");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://slack.com/api/chat.postMessage",
        expect.objectContaining({
          method: "POST",
          headers: {
            Authorization: "Bearer xoxb-test-token",
            "Content-Type": "application/json",
          },
        }),
      );

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.channel).toBe("C12345");
      expect(body.text).toBe("Hello!");
      expect(body.thread_ts).toBe("1700000000.000001");
    });

    it("throws on Slack API error", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ ok: false, error: "channel_not_found" }),
        }),
      );

      const client = new SlackClient("xoxb-test-token");
      await expect(client.postMessage("C99999", "Hello!")).rejects.toThrow(
        "Slack API error: channel_not_found",
      );
    });
  });

  describe("fetchThreadReplies", () => {
    it("fetches and sorts thread messages", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              ok: true,
              messages: [
                { ts: "1700000002.000000", text: "Second", user: "U222" },
                { ts: "1700000001.000000", text: "First", user: "U111" },
                { ts: "1700000003.000000", text: "Third", user: "U333", bot_id: "B111" },
              ],
            }),
        }),
      );

      const client = new SlackClient("xoxb-test-token");
      const messages = await client.fetchThreadReplies("C12345", "1700000000.000001");

      expect(messages).toHaveLength(3);
      expect(messages[0].body).toBe("First");
      expect(messages[1].body).toBe("Second");
      expect(messages[2].body).toBe("Third");
      expect(messages[2].isAgent).toBe(true);
      expect(messages[0].isAgent).toBe(false);
    });

    it("throws on API error", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ ok: false, error: "thread_not_found" }),
        }),
      );

      const client = new SlackClient("xoxb-test-token");
      await expect(
        client.fetchThreadReplies("C12345", "1700000000.000001"),
      ).rejects.toThrow("Slack API error: thread_not_found");
    });
  });

  describe("resolveUserName", () => {
    it("resolves a user ID to a display name", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({
              ok: true,
              user: { real_name: "John Doe", name: "johndoe" },
            }),
        }),
      );

      const client = new SlackClient("xoxb-test-token");
      const name = await client.resolveUserName("U12345");
      expect(name).toBe("John Doe");
    });

    it("caches user names", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            user: { real_name: "Jane Doe", name: "janedoe" },
          }),
      });
      vi.stubGlobal("fetch", mockFetch);

      const client = new SlackClient("xoxb-test-token");
      await client.resolveUserName("U11111");
      await client.resolveUserName("U11111");

      // Should only call the API once
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("falls back to user ID on error", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ ok: false, error: "user_not_found" }),
        }),
      );

      const client = new SlackClient("xoxb-test-token");
      const name = await client.resolveUserName("U99999");
      expect(name).toBe("U99999");
    });
  });

  describe("authTest", () => {
    it("returns ok with team name", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () =>
            Promise.resolve({ ok: true, team: "My Workspace", user_id: "U12345" }),
        }),
      );

      const client = new SlackClient("xoxb-test-token");
      const result = await client.authTest();
      expect(result.ok).toBe(true);
      expect(result.team).toBe("My Workspace");
    });

    it("returns error on invalid token", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ ok: false, error: "invalid_auth" }),
        }),
      );

      const client = new SlackClient("xoxb-bad-token");
      const result = await client.authTest();
      expect(result.ok).toBe(false);
      expect(result.error).toBe("invalid_auth");
    });
  });
});
