import { describe, it, expect } from "vitest";
import { mapZendeskToNormalized, zendeskWebhookSchema } from "./mapper.js";

const samplePayload = {
  ticket: {
    id: "12345",
    subject: "Login form broken",
    description: "The login form throws an error on submit",
    tags: ["bug", "login"],
    status: "new",
    priority: "high",
    group: { name: "web-team" },
    requester: { name: "Jane Doe", email: "jane@example.com" },
    created_at: "2025-01-15T10:30:00Z",
  },
  account: { subdomain: "acme" },
};

describe("zendeskWebhookSchema", () => {
  it("validates a correct payload", () => {
    const result = zendeskWebhookSchema.safeParse(samplePayload);
    expect(result.success).toBe(true);
  });

  it("rejects payload without required fields", () => {
    const result = zendeskWebhookSchema.safeParse({ ticket: {} });
    expect(result.success).toBe(false);
  });

  it("accepts tags as a space-separated string", () => {
    const payload = {
      ...samplePayload,
      ticket: { ...samplePayload.ticket, tags: "auto-fix zendesk_accelerated_setup" },
    };
    const result = zendeskWebhookSchema.safeParse(payload);
    expect(result.success).toBe(true);
    expect(result.data!.ticket.tags).toEqual(["auto-fix", "zendesk_accelerated_setup"]);
  });

  it("coerces ticket id to string", () => {
    const payload = {
      ...samplePayload,
      ticket: { ...samplePayload.ticket, id: 12345 },
    };
    const result = zendeskWebhookSchema.safeParse(payload);
    expect(result.success).toBe(true);
    expect(result.data!.ticket.id).toBe("12345");
  });
});

describe("mapZendeskToNormalized", () => {
  it("produces a valid NormalizedTicket", () => {
    const parsed = zendeskWebhookSchema.parse(samplePayload);
    const ticket = mapZendeskToNormalized(parsed, "acme");

    expect(ticket.id).toBeDefined();
    expect(ticket.tenantId).toBe("acme");
    expect(ticket.source).toBe("zendesk");
    expect(ticket.externalId).toMatch(/^12345:\d+$/);
    expect(ticket.threadId).toBe("12345");
    expect(ticket.title).toBe("Login form broken");
    expect(ticket.description).toBe(
      "The login form throws an error on submit",
    );
    expect(ticket.tags).toEqual(["bug", "login"]);
    expect(ticket.thread).toEqual([]);
    expect(ticket.createdAt).toBe("2025-01-15T10:30:00Z");
  });

  it("includes reply metadata", () => {
    const parsed = zendeskWebhookSchema.parse(samplePayload);
    const ticket = mapZendeskToNormalized(parsed, "acme");

    expect(ticket.replyMetadata).toEqual({
      zendesk_ticket_id: "12345",
      zendesk_group: "web-team",
      zendesk_requester_email: "jane@example.com",
    });
  });

  it("generates unique UUIDs", () => {
    const parsed = zendeskWebhookSchema.parse(samplePayload);
    const ticket1 = mapZendeskToNormalized(parsed, "acme");
    const ticket2 = mapZendeskToNormalized(parsed, "acme");
    expect(ticket1.id).not.toBe(ticket2.id);
  });

  it("preserves raw payload", () => {
    const parsed = zendeskWebhookSchema.parse(samplePayload);
    const ticket = mapZendeskToNormalized(parsed, "acme");
    expect(ticket.rawPayload).toBeDefined();
  });
});
