import { describe, expect, it, vi } from "vitest";

import { SlackSource } from "./webhook.js";

describe("SlackSource thread enrichment", () => {
  it("keeps image and non-image attachments in the rendered thread body", async () => {
    const source = new SlackSource(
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

    const enriched = await (source as any).enrichWithAttachmentContext(
      [
        {
          author: "U123",
          body: "Here is the issue",
          timestamp: "2026-04-21T10:00:00.000Z",
          attachments: [
            {
              name: "F123",
              contentName: "login-error.png",
              contentType: "image/png",
              downloadUrl: "https://files.slack.test/login-error.png",
            },
            {
              name: "F124",
              contentName: "report.pdf",
              contentType: "application/pdf",
              downloadUrl: "https://files.slack.test/report.pdf",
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
        author: "U123",
        body: [
          "Here is the issue",
          "[Image: [Image attachment — description unavailable]]",
          "[Attachment: report.pdf (application/pdf)]",
        ].join("\n"),
        timestamp: "2026-04-21T10:00:00.000Z",
        isAgent: undefined,
      },
    ]);
  });
});
