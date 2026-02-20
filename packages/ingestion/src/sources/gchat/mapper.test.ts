import { describe, it, expect } from "vitest";
import { mapGChatToNormalized, gchatEventSchema, isAddedToSpace } from "./mapper.js";

// Legacy format (top-level type)
const legacyMessageEvent = {
  type: "MESSAGE",
  eventTime: "2025-01-15T11:00:00Z",
  message: {
    name: "spaces/AAAA/messages/BBBB",
    text: "Login form is broken\nThe submit button throws an error when clicked",
    sender: {
      name: "users/123",
      displayName: "John Smith",
      email: "john@example.com",
    },
    createTime: "2025-01-15T11:00:00Z",
    thread: { name: "spaces/AAAA/threads/CCCC" },
    space: { name: "spaces/AAAA", displayName: "Engineering", type: "ROOM" },
  },
  space: { name: "spaces/AAAA" },
};

// New format (nested chat.messagePayload)
const newFormatMessageEvent = {
  chat: {
    user: {
      name: "users/101343538618459487333",
      displayName: "Karan Chugh",
      email: "karan@example.com",
      type: "HUMAN",
    },
    eventTime: "2026-02-19T20:31:39.779279Z",
    messagePayload: {
      space: {
        name: "spaces/AAQAEO9sLY4",
        type: "ROOM",
        displayName: "Masti",
      },
      message: {
        name: "spaces/AAQAEO9sLY4/messages/9bnFvrx3nNs",
        sender: {
          name: "users/101343538618459487333",
          displayName: "Karan Chugh",
          email: "karan@example.com",
          type: "HUMAN",
        },
        createTime: "2026-02-19T20:31:39.779279Z",
        text: " Please see if we can fix this  @TicketBot",
        argumentText: " Please see if we can fix this  ",
        thread: { name: "spaces/AAQAEO9sLY4/threads/9bnFvrx3nNs" },
        space: { name: "spaces/AAQAEO9sLY4", type: "ROOM", displayName: "Masti" },
      },
    },
  },
};

describe("gchatEventSchema", () => {
  it("validates a legacy MESSAGE event", () => {
    const result = gchatEventSchema.safeParse(legacyMessageEvent);
    expect(result.success).toBe(true);
  });

  it("validates a new format MESSAGE event", () => {
    const result = gchatEventSchema.safeParse(newFormatMessageEvent);
    expect(result.success).toBe(true);
  });

  it("validates a legacy ADDED_TO_SPACE event", () => {
    const result = gchatEventSchema.safeParse({
      type: "ADDED_TO_SPACE",
      space: { name: "spaces/AAAA" },
    });
    expect(result.success).toBe(true);
  });

  it("validates a new format ADDED_TO_SPACE event", () => {
    const result = gchatEventSchema.safeParse({
      chat: {
        addedToSpacePayload: { space: { name: "spaces/AAAA" } },
      },
    });
    expect(result.success).toBe(true);
  });
});

describe("isAddedToSpace", () => {
  it("detects legacy ADDED_TO_SPACE", () => {
    const event = gchatEventSchema.parse({ type: "ADDED_TO_SPACE", space: { name: "spaces/AAAA" } });
    expect(isAddedToSpace(event)).toBe(true);
  });

  it("detects new format ADDED_TO_SPACE", () => {
    const event = gchatEventSchema.parse({
      chat: { addedToSpacePayload: {} },
    });
    expect(isAddedToSpace(event)).toBe(true);
  });

  it("returns false for MESSAGE events", () => {
    const event = gchatEventSchema.parse(newFormatMessageEvent);
    expect(isAddedToSpace(event)).toBe(false);
  });
});

describe("mapGChatToNormalized — legacy format", () => {
  it("maps MESSAGE events to NormalizedTicket", () => {
    const event = gchatEventSchema.parse(legacyMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    expect(ticket).not.toBeNull();
    expect(ticket!.source).toBe("gchat");
    expect(ticket!.title).toBe("Login form is broken");
    expect(ticket!.description).toContain("Login form is broken");
    expect(ticket!.description).toContain("submit button throws an error");
    expect(ticket!.thread).toHaveLength(1);
    expect(ticket!.thread[0].author).toBe("John Smith");
  });

  it("returns null for non-MESSAGE events", () => {
    const event = gchatEventSchema.parse({
      type: "ADDED_TO_SPACE",
      space: { name: "spaces/AAAA" },
    });
    const ticket = mapGChatToNormalized(event, "test-tenant");
    expect(ticket).toBeNull();
  });

  it("extracts threadId from thread name", () => {
    const event = gchatEventSchema.parse(legacyMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    expect(ticket!.threadId).toBe("spaces/AAAA/threads/CCCC");
  });

  it("includes reply metadata for thread responses", () => {
    const event = gchatEventSchema.parse(legacyMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    expect(ticket!.replyMetadata).toEqual({
      gchat_space: "spaces/AAAA",
      gchat_thread: "spaces/AAAA/threads/CCCC",
      gchat_sender_email: "john@example.com",
    });
  });

  it("truncates title to 200 chars", () => {
    const longMessage = "A".repeat(300) + "\nMore text";
    const event = gchatEventSchema.parse({
      ...legacyMessageEvent,
      message: { ...legacyMessageEvent.message, text: longMessage },
    });
    const ticket = mapGChatToNormalized(event, "test-tenant");
    expect(ticket!.title.length).toBeLessThanOrEqual(200);
  });
});

describe("mapGChatToNormalized — new format", () => {
  it("maps new format MESSAGE to NormalizedTicket", () => {
    const event = gchatEventSchema.parse(newFormatMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    expect(ticket).not.toBeNull();
    expect(ticket!.source).toBe("gchat");
    expect(ticket!.title).toBe("Please see if we can fix this");
    expect(ticket!.thread).toHaveLength(1);
    expect(ticket!.thread[0].author).toBe("Karan Chugh");
  });

  it("uses argumentText (bot mention stripped) over raw text", () => {
    const event = gchatEventSchema.parse(newFormatMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    // argumentText has the mention stripped out
    expect(ticket!.description).not.toContain("@TicketBot");
    expect(ticket!.description).toContain("Please see if we can fix this");
  });

  it("extracts threadId from new format", () => {
    const event = gchatEventSchema.parse(newFormatMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    expect(ticket!.threadId).toBe("spaces/AAQAEO9sLY4/threads/9bnFvrx3nNs");
  });

  it("includes correct reply metadata", () => {
    const event = gchatEventSchema.parse(newFormatMessageEvent);
    const ticket = mapGChatToNormalized(event, "test-tenant");

    expect(ticket!.replyMetadata).toEqual({
      gchat_space: "spaces/AAQAEO9sLY4",
      gchat_thread: "spaces/AAQAEO9sLY4/threads/9bnFvrx3nNs",
      gchat_sender_email: "karan@example.com",
    });
  });

  it("returns null for new format ADDED_TO_SPACE", () => {
    const event = gchatEventSchema.parse({
      chat: { addedToSpacePayload: {} },
    });
    const ticket = mapGChatToNormalized(event, "test-tenant");
    expect(ticket).toBeNull();
  });
});
