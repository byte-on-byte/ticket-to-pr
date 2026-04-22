import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { setupSessions } from "../../db/schema.js";
import { logger } from "../../shared/logger.js";
import { resolveAuthorizedTenantId } from "../../admin/security.js";

export class OpenCodeProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "opencode",
    name: "OpenCode",
    description:
      "OpenCode CLI agent. Authenticate with an API key or log in via GitHub Copilot device code flow.",
    icon: "opencode",
    category: "coding_agent",
    setupMethods: ["api_key", "device_code"],
    configFields: [
      {
        key: "provider",
        label: "Provider",
        type: "text",
        required: false,
        placeholder: "copilot",
        helpText: "e.g. copilot, openai, anthropic (default: copilot)",
      },
      {
        key: "apiKey",
        label: "API Key",
        type: "password",
        required: false,
        placeholder: "sk-...",
        helpText: "Leave empty to use GitHub Copilot device code login",
      },
      {
        key: "model",
        label: "Model",
        type: "text",
        required: false,
        placeholder: "gpt-4.1",
        helpText: "Optional model override",
      },
    ],
    docsUrl: "https://opencode.ai/docs",
  };

  private credentialResolver: CredentialResolver | null = null;

  constructor(
    private config: Config,
    private db: NodePgDatabase<any>,
  ) {}

  setCredentialResolver(resolver: CredentialResolver): void {
    this.credentialResolver = resolver;
  }

  async initialize(_credentials: Record<string, string>): Promise<void> {
    // Stateless
  }

  registerRoutes(app: FastifyInstance): void {
    // POST /api/admin/integrations/opencode/device-code/start — GitHub Copilot device code
    app.post("/api/admin/integrations/opencode/device-code/start", async (request, reply) => {
      const body = request.body as { tenantId?: string };
      const tenantId = await resolveAuthorizedTenantId(request, this.db, body?.tenantId ?? null);
      const log = logger.child({ integration: "opencode", flow: "device-code" });

      try {
        const response = await fetch("https://github.com/login/device/code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: "Iv1.b507a08c87ecfe98",
            scope: "read:user",
          }),
        });

        if (!response.ok) {
          const errorBody = await response.text();
          log.error({ status: response.status, body: errorBody }, "Device code request failed");
          return reply.status(502).send({ error: "Failed to start device code flow" });
        }

        const data = (await response.json()) as {
          device_code: string;
          user_code: string;
          verification_uri: string;
          expires_in: number;
          interval: number;
        };

        const sessionId = randomBytes(16).toString("hex");
        await this.db.insert(setupSessions).values({
          integrationId: "opencode",
          tenantId,
          state: sessionId,
          metadata: { deviceCode: data.device_code, interval: data.interval },
          expiresAt: new Date(Date.now() + data.expires_in * 1000),
        });

        return reply.send({
          sessionId,
          userCode: data.user_code,
          verificationUrl: data.verification_uri,
          expiresIn: data.expires_in,
          interval: data.interval,
        });
      } catch (err) {
        log.error({ error: err }, "Device code start failed");
        return reply.status(500).send({ error: "Internal error" });
      }
    });

    // POST /api/admin/integrations/opencode/device-code/poll
    app.post("/api/admin/integrations/opencode/device-code/poll", async (request, reply) => {
      const body = request.body as { sessionId?: string; tenantId?: string };
      const sessionId = body?.sessionId;
      const log = logger.child({ integration: "opencode", flow: "device-code-poll" });

      if (!sessionId) {
        return reply.status(400).send({ error: "sessionId is required" });
      }

      const { eq } = await import("drizzle-orm");
      const [session] = await this.db
        .select()
        .from(setupSessions)
        .where(eq(setupSessions.state, sessionId))
        .limit(1);

      if (!session) {
        return reply.status(404).send({ error: "Session not found or expired" });
      }

      if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
        await this.db.delete(setupSessions).where(eq(setupSessions.state, sessionId));
        return reply.status(404).send({ error: "Session not found or expired" });
      }

      const tenantId = await resolveAuthorizedTenantId(request, this.db, session.tenantId);

      const metadata = session.metadata as { deviceCode?: string } | null;
      if (!metadata?.deviceCode) {
        return reply.status(400).send({ error: "Invalid session" });
      }

      try {
        const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: "Iv1.b507a08c87ecfe98",
            device_code: metadata.deviceCode,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          }),
        });

        const tokenData = (await tokenResponse.json()) as {
          access_token?: string;
          error?: string;
          error_description?: string;
        };

        if (tokenData.error === "authorization_pending") {
          return reply.send({ status: "pending" });
        }

        if (tokenData.error === "slow_down") {
          return reply.send({ status: "pending", slowDown: true });
        }

        if (tokenData.error) {
          return reply.send({ status: "error", error: tokenData.error_description || tokenData.error });
        }

        if (!tokenData.access_token) {
          return reply.send({ status: "error", error: "No access token received" });
        }

        const credentials: Record<string, string> = {
          apiKey: tokenData.access_token,
          provider: "copilot",
          authMethod: "oauth",
        };

        if (this.credentialResolver) {
          await this.credentialResolver.store("opencode", tenantId, credentials);
        }

        await this.db.delete(setupSessions).where(eq(setupSessions.state, sessionId));

        log.info({ tenantId }, "OpenCode device code flow completed");
        return reply.send({ status: "complete" });
      } catch (err) {
        log.error({ error: err }, "Device code poll failed");
        return reply.status(500).send({ error: "Poll failed" });
      }
    });
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("opencode", tenantId)
      : {};

    if (!creds.apiKey) {
      return {
        healthy: false,
        message: "OpenCode not configured — missing API key",
        checkedAt: new Date().toISOString(),
      };
    }

    return {
      healthy: true,
      message: `OpenCode configured (provider: ${creds.provider ?? "default"})`,
      details: { provider: creds.provider, authMethod: creds.authMethod },
      checkedAt: new Date().toISOString(),
    };
  }

  async validateCredentials(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }> {
    if (!credentials.apiKey) {
      return { valid: false, error: "Missing API key" };
    }
    // OpenCode supports multiple providers — basic presence check
    return { valid: true };
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("opencode", tenantId);
    }
  }
}
