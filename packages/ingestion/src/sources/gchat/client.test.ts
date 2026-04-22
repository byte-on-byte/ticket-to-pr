import { afterEach, describe, expect, it, vi } from "vitest";

import { GChatClient } from "./client.js";

describe("GChatClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches all pages of a thread and strips leading bot mentions", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          messages: [
            {
              text: "<users/123> First question",
              sender: { displayName: "Karan", type: "HUMAN" },
              createTime: "2026-04-21T10:00:00.000Z",
            },
          ],
          nextPageToken: "page-2",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          messages: [
            {
              text: "@ticket-to-pr follow-up answer",
              sender: { displayName: "Karan", type: "HUMAN" },
              createTime: "2026-04-21T10:00:01.000Z",
            },
            {
              text: "Automated reply",
              sender: { displayName: "ticket-to-pr", type: "BOT" },
              createTime: "2026-04-21T10:00:02.000Z",
            },
          ],
        }),
      });

    vi.stubGlobal("fetch", fetchMock);

    const client = GChatClient.fromCredentials({
      oauthClientId: "client-id",
      oauthClientSecret: "client-secret",
      oauthRefreshToken: "refresh-token",
    });
    (client as any).getUserToken = vi.fn().mockResolvedValue("user-token");

    const messages = await client.fetchThreadMessages("spaces/test", "spaces/test/threads/abc");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(messages).toEqual([
      expect.objectContaining({
        body: "First question",
        isAgent: false,
      }),
      expect.objectContaining({
        body: "follow-up answer",
        isAgent: false,
      }),
      expect.objectContaining({
        body: "Automated reply",
        isAgent: true,
      }),
    ]);
  });

  it("falls back to app-auth thread reads when user auth is unavailable", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        messages: [
          {
            text: "Service-account readable thread",
            sender: { displayName: "Karan", type: "HUMAN" },
            createTime: "2026-04-21T10:00:00.000Z",
          },
        ],
      }),
    });

    vi.stubGlobal("fetch", fetchMock);

    const client = GChatClient.fromCredentials({
      serviceAccountKey: JSON.stringify({
        client_email: "ticket-to-pr@test.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n",
      }),
    });
    (client as any).getUserToken = vi.fn().mockResolvedValue(null);
    (client as any).getAppReadToken = vi.fn().mockResolvedValue("app-read-token");

    const messages = await client.fetchThreadMessages("spaces/test", "spaces/test/threads/abc");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer app-read-token",
        }),
      }),
    );
    expect(messages).toEqual([
      expect.objectContaining({
        body: "Service-account readable thread",
        isAgent: false,
      }),
    ]);
  });

  it("uses a stored access token for thread reads when no refresh token is available", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        messages: [
          {
            text: "Thread available for the current browser session",
            sender: { displayName: "Karan", type: "HUMAN" },
            createTime: "2026-04-21T10:00:00.000Z",
          },
        ],
      }),
    });

    vi.stubGlobal("fetch", fetchMock);

    const client = GChatClient.fromCredentials({
      oauthClientId: "client-id",
      oauthClientSecret: "client-secret",
      oauthAccessToken: "short-lived-access-token",
    });

    const messages = await client.fetchThreadMessages("spaces/test", "spaces/test/threads/abc");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer short-lived-access-token",
        }),
      }),
    );
    expect(messages).toEqual([
      expect.objectContaining({
        body: "Thread available for the current browser session",
        isAgent: false,
      }),
    ]);
  });
});
