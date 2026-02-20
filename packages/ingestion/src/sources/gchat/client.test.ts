import { describe, it, expect, vi, afterEach } from "vitest";
import { GChatClient } from "./client.js";
import type { Config } from "../../config.js";

// Mock google-auth-library
vi.mock("google-auth-library", () => ({
  GoogleAuth: vi.fn().mockImplementation(() => ({
    getClient: vi.fn().mockResolvedValue({
      getAccessToken: vi.fn().mockResolvedValue({ token: "mock-bot-token" }),
    }),
  })),
  OAuth2Client: vi.fn().mockImplementation(() => ({
    setCredentials: vi.fn(),
    getAccessToken: vi.fn().mockResolvedValue({ token: "mock-user-token" }),
  })),
}));

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    REDIS_HOST: "localhost",
    REDIS_PORT: 6379,
    REDIS_PASSWORD: "",
    DATABASE_URL: "postgres://localhost/test",
    PORT: 3000,
    NODE_ENV: "test",
    LOG_LEVEL: "info",
    OPENAI_MODEL: "gpt-4o",
    GCHAT_SERVICE_ACCOUNT_KEY_PATH: "/tmp/sa-key.json",
    ...overrides,
  } as Config;
}

function makeConfigWithOAuth(overrides: Partial<Config> = {}): Config {
  return makeConfig({
    GCHAT_OAUTH_CLIENT_ID: "test-client-id",
    GCHAT_OAUTH_CLIENT_SECRET: "test-secret",
    GCHAT_OAUTH_REFRESH_TOKEN: "test-refresh-token",
    ...overrides,
  });
}

describe("GChatClient.fetchThreadMessages", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches and sorts multiple messages chronologically", async () => {
    const apiResponse = {
      messages: [
        {
          name: "spaces/S1/messages/M2",
          text: "Second message",
          sender: { displayName: "Bob", type: "HUMAN" },
          createTime: "2025-01-15T11:05:00Z",
        },
        {
          name: "spaces/S1/messages/M1",
          text: "First message — the bug report",
          sender: { displayName: "Alice", type: "HUMAN" },
          createTime: "2025-01-15T11:00:00Z",
        },
        {
          name: "spaces/S1/messages/M3",
          text: "Bot response",
          sender: { displayName: "TicketBot", type: "BOT" },
          createTime: "2025-01-15T11:10:00Z",
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(apiResponse), { status: 200 }),
      ),
    );

    const client = new GChatClient(makeConfig());
    const messages = await client.fetchThreadMessages("spaces/S1", "spaces/S1/threads/T1");

    expect(messages).toHaveLength(3);

    // Sorted chronologically
    expect(messages[0].author).toBe("Alice");
    expect(messages[0].body).toBe("First message — the bug report");
    expect(messages[0].timestamp).toBe("2025-01-15T11:00:00Z");
    expect(messages[0].isAgent).toBe(false);

    expect(messages[1].author).toBe("Bob");
    expect(messages[1].isAgent).toBe(false);

    expect(messages[2].author).toBe("TicketBot");
    expect(messages[2].isAgent).toBe(true);
  });

  it("includes attachment metadata on messages", async () => {
    const apiResponse = {
      messages: [
        {
          name: "spaces/S1/messages/M1",
          text: "Here's a screenshot",
          sender: { displayName: "Alice", type: "HUMAN" },
          createTime: "2025-01-15T11:00:00Z",
          attachment: [
            {
              name: "spaces/S1/messages/M1/attachments/A1",
              contentName: "screenshot.png",
              contentType: "image/png",
              downloadUri: "https://chat.googleapis.com/v1/media/download/screenshot.png",
            },
          ],
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(apiResponse), { status: 200 }),
      ),
    );

    const client = new GChatClient(makeConfig());
    const messages = await client.fetchThreadMessages("spaces/S1", "spaces/S1/threads/T1");

    expect(messages).toHaveLength(1);
    expect(messages[0].attachments).toHaveLength(1);
    expect(messages[0].attachments![0].contentType).toBe("image/png");
    expect(messages[0].attachments![0].downloadUri).toContain("screenshot.png");
  });

  it("throws on API failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response("Forbidden", { status: 403, statusText: "Forbidden" }),
      ),
    );

    const client = new GChatClient(makeConfig());

    await expect(
      client.fetchThreadMessages("spaces/S1", "spaces/S1/threads/T1"),
    ).rejects.toThrow("GChat API error: 403 Forbidden");
  });

  it("returns empty array when no auth is configured", async () => {
    const client = new GChatClient(
      makeConfig({ GCHAT_SERVICE_ACCOUNT_KEY_PATH: undefined }),
    );

    const messages = await client.fetchThreadMessages("spaces/S1", "spaces/S1/threads/T1");
    expect(messages).toEqual([]);
  });

  it("downloads attachment via two-step metadata + media API using bot token", async () => {
    const mockImageData = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const attachmentMetadata = {
      attachmentDataRef: { resourceName: "media/AMhMFiW_abc123" },
    };

    const mockFetch = vi.fn()
      // Step 1: attachment metadata (uses bot token for chat.bot scope)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(attachmentMetadata), { status: 200 }),
      )
      // Step 2: media download (uses bot token for chat.bot scope)
      .mockResolvedValueOnce(
        new Response(mockImageData, { status: 200 }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const client = new GChatClient(makeConfigWithOAuth());
    const buffer = await client.downloadAttachment("spaces/S1/messages/M1/attachments/A1");

    expect(buffer).toBeInstanceOf(Buffer);
    // Step 1: fetches attachment metadata with bot token (chat.bot scope required)
    expect(mockFetch).toHaveBeenNthCalledWith(1,
      "https://chat.googleapis.com/v1/spaces/S1/messages/M1/attachments/A1",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer mock-bot-token",
        }),
      }),
    );
    // Step 2: downloads via media API with bot token
    expect(mockFetch).toHaveBeenNthCalledWith(2,
      "https://chat.googleapis.com/v1/media/media/AMhMFiW_abc123?alt=media",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer mock-bot-token",
        }),
      }),
    );
  });

  it("prefers user OAuth token over bot token for reading", async () => {
    const apiResponse = { messages: [] };

    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(apiResponse), { status: 200 }),
    );
    vi.stubGlobal("fetch", mockFetch);

    const client = new GChatClient(makeConfigWithOAuth());
    await client.fetchThreadMessages("spaces/S1", "spaces/S1/threads/T1");

    // Should use the user OAuth token
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer mock-user-token",
        }),
      }),
    );
  });
});
