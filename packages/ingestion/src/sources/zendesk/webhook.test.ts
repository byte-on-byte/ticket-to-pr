import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";
import { verifyZendeskSignature } from "./webhook.js";

describe("verifyZendeskSignature", () => {
  const secret = "test-webhook-secret";

  function makeSignature(timestamp: string, body: string): string {
    const signBody = timestamp + body;
    return createHmac("sha256", secret).update(signBody).digest("base64");
  }

  it("accepts valid signature", () => {
    const timestamp = "1705312200";
    const body = '{"ticket":{"id":"123"}}';
    const signature = makeSignature(timestamp, body);

    expect(verifyZendeskSignature(signature, timestamp, body, secret)).toBe(
      true,
    );
  });

  it("rejects invalid signature", () => {
    const timestamp = "1705312200";
    const body = '{"ticket":{"id":"123"}}';

    expect(
      verifyZendeskSignature("invalid-sig", timestamp, body, secret),
    ).toBe(false);
  });

  it("rejects tampered body", () => {
    const timestamp = "1705312200";
    const body = '{"ticket":{"id":"123"}}';
    const signature = makeSignature(timestamp, body);

    const tamperedBody = '{"ticket":{"id":"456"}}';
    expect(
      verifyZendeskSignature(signature, timestamp, tamperedBody, secret),
    ).toBe(false);
  });

  it("rejects different timestamp", () => {
    const timestamp = "1705312200";
    const body = '{"ticket":{"id":"123"}}';
    const signature = makeSignature(timestamp, body);

    expect(
      verifyZendeskSignature(signature, "9999999999", body, secret),
    ).toBe(false);
  });
});
