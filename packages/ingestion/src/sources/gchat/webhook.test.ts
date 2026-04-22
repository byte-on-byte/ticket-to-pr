import { OAuth2Client } from "google-auth-library";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GChatSource, verifyGChatBearerToken } from "./webhook.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("verifyGChatBearerToken", () => {
  it("verifies URL audiences using Google ID token verification", async () => {
    const verifyIdToken = vi
      .spyOn(OAuth2Client.prototype, "verifyIdToken")
      .mockResolvedValue({
        getPayload: () => ({
          email_verified: true,
          email: "chat@system.gserviceaccount.com",
        }),
      } as any);
    const verifySignedJwt = vi
      .spyOn(OAuth2Client.prototype, "verifySignedJwtWithCertsAsync")
      .mockResolvedValue({
        getPayload: () => ({
          iss: "chat@system.gserviceaccount.com",
          aud: "1234567890",
        }),
      } as any);

    await expect(verifyGChatBearerToken({
      SERVICE_BASE_URL: "https://agent.example.com",
      PORT: 3000,
    } as any, "Bearer signed-token")).resolves.toBe(true);

    expect(verifyIdToken).toHaveBeenCalledOnce();
    expect(verifySignedJwt).not.toHaveBeenCalled();
  });

  it("verifies project-number audiences with signed JWT cert validation", async () => {
    const verifyIdToken = vi
      .spyOn(OAuth2Client.prototype, "verifyIdToken")
      .mockResolvedValue({
        getPayload: () => ({
          email_verified: true,
          email: "chat@system.gserviceaccount.com",
        }),
      } as any);
    const verifySignedJwt = vi
      .spyOn(OAuth2Client.prototype, "verifySignedJwtWithCertsAsync")
      .mockResolvedValue({
        getPayload: () => ({
          iss: "chat@system.gserviceaccount.com",
          aud: "1234567890",
        }),
      } as any);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => "public, max-age=600" },
      json: async () => ({ key1: "cert" }),
    });

    await expect(verifyGChatBearerToken({
      GCHAT_AUTH_AUDIENCE: "1234567890",
      SERVICE_BASE_URL: "https://agent.example.com",
      PORT: 3000,
    } as any, "Bearer signed-jwt", fetchMock as any)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(verifySignedJwt).toHaveBeenCalledOnce();
    expect(verifyIdToken).not.toHaveBeenCalled();
  });
});

describe("GChatSource thread enrichment", () => {
  it("keeps image and non-image attachments in the rendered thread body", async () => {
    const source = new GChatSource(
      {
        OPENAI_MODEL: "gpt-4o",
        REDIS_HOST: "localhost",
        REDIS_PORT: 6379,
      } as any,
      {} as any,
      {} as any,
      {} as any,
      null as any,
    );

    (source as any).client = {
      downloadAttachment: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3])),
    };

    const enriched = await (source as any).enrichWithAttachmentContext(
      [
        {
          author: "Karan",
          body: "Please check this thread",
          timestamp: "2026-04-21T10:00:00.000Z",
          attachments: [
            {
              name: "spaces/x/attachments/a1",
              contentName: "screenshot.png",
              contentType: "image/png",
            },
            {
              name: "spaces/x/attachments/a2",
              contentName: "incident-notes.pdf",
              contentType: "application/pdf",
            },
          ],
        },
      ],
      {
        downloadAttachment: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3])),
      },
      "tenant-1",
    );

    expect(enriched).toEqual([
      {
        author: "Karan",
        body: [
          "Please check this thread",
          "[Image: [Image attachment — description unavailable]]",
          "[Attachment: incident-notes.pdf (application/pdf)]",
        ].join("\n"),
        timestamp: "2026-04-21T10:00:00.000Z",
        isAgent: undefined,
      },
    ]);
  });
});
