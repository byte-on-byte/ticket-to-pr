import { createHmac } from "node:crypto";
import fastify from "fastify";
import { describe, it, expect } from "vitest";
import { WebhookVerificationError } from "../../shared/errors.js";
import { ZendeskSource, verifyZendeskSignature } from "./webhook.js";

describe("verifyZendeskSignature", () => {
  const secret = "test-webhook-secret";

  function makeSignature(timestamp: string, body: string): string {
    const signBody = timestamp + body;
    return createHmac("sha256", secret).update(signBody).digest("base64");
  }

  function makeFreshTimestamp(): string {
    return String(Math.floor(Date.now() / 1000));
  }

  it("accepts valid signature", () => {
    const timestamp = makeFreshTimestamp();
    const body = '{"ticket":{"id":"123"}}';
    const signature = makeSignature(timestamp, body);

    expect(verifyZendeskSignature(signature, timestamp, body, secret)).toBe(
      true,
    );
  });

  it("rejects invalid signature", () => {
    const timestamp = makeFreshTimestamp();
    const body = '{"ticket":{"id":"123"}}';

    expect(
      verifyZendeskSignature("invalid-sig", timestamp, body, secret),
    ).toBe(false);
  });

  it("rejects tampered body", () => {
    const timestamp = makeFreshTimestamp();
    const body = '{"ticket":{"id":"123"}}';
    const signature = makeSignature(timestamp, body);

    const tamperedBody = '{"ticket":{"id":"456"}}';
    expect(
      verifyZendeskSignature(signature, timestamp, tamperedBody, secret),
    ).toBe(false);
  });

  it("rejects different timestamp", () => {
    const timestamp = makeFreshTimestamp();
    const body = '{"ticket":{"id":"123"}}';
    const signature = makeSignature(timestamp, body);

    expect(
      verifyZendeskSignature(signature, "9999999999", body, secret),
    ).toBe(false);
  });
});

describe("ZendeskSource security", () => {
  it("rejects query-token authentication when the insecure fallback is disabled", async () => {
    const app = fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof WebhookVerificationError || (error as Error).name === "WebhookVerificationError") {
        return reply.status(401).send({ error: error.message });
      }
      return reply.status(500).send({ error: "internal_error" });
    });

    const source = new ZendeskSource(
      {
        ALLOW_INSECURE_ZENDESK_WEBHOOK_TOKEN: false,
        ZENDESK_TENANT_ID: "tenant-1",
        REDIS_HOST: "localhost",
        REDIS_PORT: 6379,
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {
        resolve: async () => ({ webhookToken: "token-123" }),
      } as any,
    );
    source.registerRoutes(app);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/zendesk?token=token-123",
      payload: {
        ticket: {
          id: "123",
          subject: "Need help",
          description: "Please investigate",
          tags: [],
          created_at: "2026-04-22T00:00:00.000Z",
        },
        account: { subdomain: "acme" },
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: "Zendesk query-token authentication is disabled",
    });

    await app.close();
  });
});
