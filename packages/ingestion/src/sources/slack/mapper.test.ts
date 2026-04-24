import { describe, it, expect } from "vitest";
import {
  slackUrlVerificationSchema,
  slackEventEnvelopeSchema,
  isUrlVerification,
  getSlackEffectiveEvent,
  isSlackThreadReply,
  shouldProcessSlackEvent,
  slackTextHasBotMention,
  stripBotMention,
  mapSlackToNormalized,
} from "./mapper.js";

const baseEnvelope = {
  type: "event_callback" as const,
  token: "test-token",
  team_id: "T12345",
  event: {
    type: "app_mention",
    channel: "C12345",
    ts: "1700000000.000100",
    text: "<@U99999> fix the login bug",
    user: "U11111",
  },
};

describe("slackUrlVerificationSchema", () => {
  it("validates a url_verification payload", () => {
    const payload = {
      type: "url_verification",
      token: "some-token",
      challenge: "challenge-value",
    };
    const result = slackUrlVerificationSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.challenge).toBe("challenge-value");
    }
  });

  it("rejects non-url_verification types", () => {
    const payload = {
      type: "event_callback",
      challenge: "value",
    };
    const result = slackUrlVerificationSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });
});

describe("slackEventEnvelopeSchema", () => {
  it("validates a valid event_callback payload", () => {
    const result = slackEventEnvelopeSchema.safeParse(baseEnvelope);
    expect(result.success).toBe(true);
  });

  it("rejects payload missing team_id", () => {
    const { team_id, ...rest } = baseEnvelope;
    const result = slackEventEnvelopeSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it("rejects payload with wrong type", () => {
    const result = slackEventEnvelopeSchema.safeParse({
      ...baseEnvelope,
      type: "url_verification",
    });
    expect(result.success).toBe(false);
  });
});

describe("isUrlVerification", () => {
  it("returns true for url_verification payloads", () => {
    expect(isUrlVerification({ type: "url_verification", challenge: "abc" })).toBe(true);
  });

  it("returns false for event_callback payloads", () => {
    expect(isUrlVerification(baseEnvelope)).toBe(false);
  });

  it("returns false for null", () => {
    expect(isUrlVerification(null)).toBe(false);
  });
});

describe("stripBotMention", () => {
  it("detects bot mentions", () => {
    expect(slackTextHasBotMention("<@U99999> hello")).toBe(true);
    expect(slackTextHasBotMention("hello there")).toBe(false);
  });

  it("strips <@UBOTID> prefix", () => {
    expect(stripBotMention("<@U99999> fix the login bug")).toBe("fix the login bug");
  });

  it("handles text without mention", () => {
    expect(stripBotMention("fix the login bug")).toBe("fix the login bug");
  });

  it("handles only mention (empty after strip)", () => {
    expect(stripBotMention("<@U99999>")).toBe("");
  });

  it("strips lowercase user IDs", () => {
    expect(stripBotMention("<@u99999> hello")).toBe("hello");
  });
});

describe("Slack event routing helpers", () => {
  it("identifies thread replies", () => {
    expect(isSlackThreadReply({
      ts: "1700000000.000100",
      thread_ts: "1700000000.000001",
    })).toBe(true);
    expect(isSlackThreadReply({
      ts: "1700000000.000100",
      thread_ts: undefined,
    })).toBe(false);
  });

  it("keeps top-level ticket creation limited to app mentions", () => {
    expect(shouldProcessSlackEvent(baseEnvelope)).toBe(true);
    expect(shouldProcessSlackEvent({
      ...baseEnvelope,
      event: {
        ...baseEnvelope.event,
        type: "message",
        text: "hello team",
      },
    })).toBe(false);
  });

  it("allows plain thread replies when the thread is already tracked", () => {
    expect(shouldProcessSlackEvent({
      ...baseEnvelope,
      event: {
        ...baseEnvelope.event,
        type: "message",
        thread_ts: "1700000000.000001",
        text: "yes this repo only",
      },
    }, { trackedThreadExists: true })).toBe(true);
  });

  it("ignores plain thread replies for unrelated threads", () => {
    expect(shouldProcessSlackEvent({
      ...baseEnvelope,
      event: {
        ...baseEnvelope.event,
        type: "message",
        thread_ts: "1700000000.000001",
        text: "random reply",
      },
    }, { trackedThreadExists: false })).toBe(false);
  });

  it("uses nested message payloads for threaded reply events", () => {
    const envelope = {
      ...baseEnvelope,
      event: {
        ...baseEnvelope.event,
        type: "message",
        text: undefined,
        thread_ts: undefined,
        message: {
          type: "message",
          ts: "1700000001.000200",
          thread_ts: "1700000000.000100",
          text: "yes this repo only",
          user: "U11111",
        },
      },
    };

    expect(getSlackEffectiveEvent(envelope as any)).toMatchObject({
      ts: "1700000001.000200",
      thread_ts: "1700000000.000100",
      text: "yes this repo only",
    });
    expect(shouldProcessSlackEvent(envelope as any, { trackedThreadExists: true })).toBe(true);
  });
});

describe("mapSlackToNormalized", () => {
  it("maps an app_mention event to NormalizedTicket", () => {
    const result = mapSlackToNormalized(baseEnvelope, "tenant-1", "John Doe");
    expect(result).not.toBeNull();
    expect(result!.source).toBe("slack");
    expect(result!.tenantId).toBe("tenant-1");
    expect(result!.title).toBe("fix the login bug");
    expect(result!.description).toBe("fix the login bug");
    expect(result!.externalId).toBe("C12345:1700000000.000100");
    expect(result!.thread[0].author).toBe("John Doe");
  });

  it("sets threadId from thread_ts when present", () => {
    const envelope = {
      ...baseEnvelope,
      event: { ...baseEnvelope.event, thread_ts: "1700000000.000001" },
    };
    const result = mapSlackToNormalized(envelope, "tenant-1");
    expect(result!.threadId).toBe("C12345:1700000000.000001");
  });

  it("sets threadId from ts when thread_ts is absent", () => {
    const result = mapSlackToNormalized(baseEnvelope, "tenant-1");
    expect(result!.threadId).toBe("C12345:1700000000.000100");
  });

  it("includes reply metadata", () => {
    const result = mapSlackToNormalized(baseEnvelope, "tenant-1");
    expect(result!.replyMetadata).toEqual({
      slack_channel: "C12345",
      slack_thread_ts: "1700000000.000100",
      slack_team: "T12345",
    });
  });

  it("returns null for bot messages (bot_id present)", () => {
    const envelope = {
      ...baseEnvelope,
      event: { ...baseEnvelope.event, bot_id: "B12345" },
    };
    const result = mapSlackToNormalized(envelope, "tenant-1");
    expect(result).toBeNull();
  });

  it("returns null for bot_message subtype", () => {
    const envelope = {
      ...baseEnvelope,
      event: { ...baseEnvelope.event, subtype: "bot_message" },
    };
    const result = mapSlackToNormalized(envelope, "tenant-1");
    expect(result).toBeNull();
  });

  it("returns null when text is empty", () => {
    const envelope = {
      ...baseEnvelope,
      event: { ...baseEnvelope.event, text: "" },
    };
    const result = mapSlackToNormalized(envelope, "tenant-1");
    expect(result).toBeNull();
  });

  it("returns null when text is only a bot mention", () => {
    const envelope = {
      ...baseEnvelope,
      event: { ...baseEnvelope.event, text: "<@U99999>" },
    };
    const result = mapSlackToNormalized(envelope, "tenant-1");
    expect(result).toBeNull();
  });

  it("truncates title to 200 characters", () => {
    const longText = "a".repeat(300);
    const envelope = {
      ...baseEnvelope,
      event: { ...baseEnvelope.event, text: longText },
    };
    const result = mapSlackToNormalized(envelope, "tenant-1");
    expect(result!.title.length).toBe(200);
  });

  it("converts Unix timestamp to ISO string", () => {
    const result = mapSlackToNormalized(baseEnvelope, "tenant-1");
    const date = new Date(result!.createdAt);
    // ts "1700000000.000100" = 1700000000.0001 seconds = 1700000000000.1 ms, rounded to 1700000000000
    expect(date.getTime()).toBe(1700000000000);
  });

  it("falls back to user ID when no userName provided", () => {
    const result = mapSlackToNormalized(baseEnvelope, "tenant-1");
    expect(result!.thread[0].author).toBe("U11111");
  });

  it("maps nested threaded reply payloads when top-level text is absent", () => {
    const envelope = {
      ...baseEnvelope,
      event: {
        ...baseEnvelope.event,
        type: "message",
        text: undefined,
        message: {
          type: "message",
          ts: "1700000001.000200",
          thread_ts: "1700000000.000100",
          text: "this is the repo",
          user: "U11111",
        },
      },
    };

    const result = mapSlackToNormalized(envelope as any, "tenant-1");
    expect(result).not.toBeNull();
    expect(result!.externalId).toBe("C12345:1700000001.000200");
    expect(result!.threadId).toBe("C12345:1700000000.000100");
    expect(result!.description).toBe("this is the repo");
  });
});
