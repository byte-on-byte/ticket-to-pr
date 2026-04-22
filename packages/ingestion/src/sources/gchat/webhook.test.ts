import { describe, expect, it, vi } from "vitest";

import { GChatSource } from "./webhook.js";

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
