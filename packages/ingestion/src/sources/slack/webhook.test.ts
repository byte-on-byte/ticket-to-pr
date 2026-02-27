import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import { verifySlackSignature } from "./webhook.js";

describe("verifySlackSignature", () => {
  const signingSecret = "test-signing-secret";

  function makeSignature(timestamp: string, body: string): string {
    const sigBasestring = `v0:${timestamp}:${body}`;
    return `v0=${createHmac("sha256", signingSecret).update(sigBasestring).digest("hex")}`;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("accepts a valid signature", () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = '{"type":"event_callback"}';
    const signature = makeSignature(timestamp, body);

    expect(verifySlackSignature(signingSecret, timestamp, body, signature)).toBe(true);
  });

  it("rejects an invalid signature", () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = '{"type":"event_callback"}';
    const signature = "v0=invalidsignature";

    expect(verifySlackSignature(signingSecret, timestamp, body, signature)).toBe(false);
  });

  it("rejects a request with timestamp older than 5 minutes", () => {
    const oldTimestamp = String(Math.floor(Date.now() / 1000) - 600); // 10 minutes ago
    const body = '{"type":"event_callback"}';
    const signature = makeSignature(oldTimestamp, body);

    expect(verifySlackSignature(signingSecret, oldTimestamp, body, signature)).toBe(false);
  });

  it("accepts a request within the 5-minute window", () => {
    const timestamp = String(Math.floor(Date.now() / 1000) - 200); // 200 seconds ago
    const body = '{"type":"event_callback"}';
    const signature = makeSignature(timestamp, body);

    expect(verifySlackSignature(signingSecret, timestamp, body, signature)).toBe(true);
  });

  it("rejects when body has been tampered with", () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = '{"type":"event_callback"}';
    const signature = makeSignature(timestamp, body);

    expect(verifySlackSignature(signingSecret, timestamp, body + "tampered", signature)).toBe(false);
  });

  it("rejects when signature length differs (timing-safe check)", () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = '{"type":"event_callback"}';
    // Shorter signature
    const signature = "v0=abc";

    expect(verifySlackSignature(signingSecret, timestamp, body, signature)).toBe(false);
  });
});
