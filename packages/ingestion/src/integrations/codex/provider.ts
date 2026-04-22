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

export class CodexProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "codex",
    name: "Codex",
    description:
      "OpenAI Codex CLI agent. Authenticate with an API key or device code (ChatGPT) login.",
    icon: "codex",
    category: "coding_agent",
    setupMethods: ["api_key", "device_code"],
    configFields: [
      {
        key: "apiKey",
        label: "OpenAI API Key",
        type: "password",
        required: false,
        placeholder: "sk-...",
        helpText: "Leave empty to use device code (ChatGPT) login instead",
      },
      {
        key: "model",
        label: "Model",
        type: "text",
        required: false,
        placeholder: "o4-mini",
        helpText: "Optional model override for Codex",
      },
    ],
    docsUrl: "https://github.com/openai/codex",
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
    const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
    const OPENAI_AUTH_BASE = "https://auth.openai.com";

    // POST /api/admin/integrations/codex/device-code/start
    app.post("/api/admin/integrations/codex/device-code/start", async (request, reply) => {
      const body = request.body as { tenantId?: string };
      const tenantId = await resolveAuthorizedTenantId(request, this.db, body?.tenantId ?? null);
      const log = logger.child({ integration: "codex", flow: "device-code" });

      try {
        // Step 1: Request user code from OpenAI's custom device auth endpoint
        const response = await fetch(`${OPENAI_AUTH_BASE}/api/accounts/deviceauth/usercode`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: OPENAI_CLIENT_ID }),
        });

        if (!response.ok) {
          const errorBody = await response.text();
          log.error({ status: response.status, body: errorBody }, "Device code request failed");
          return reply.status(502).send({ error: "Failed to start device code flow" });
        }

        const data = (await response.json()) as {
          device_auth_id: string;
          user_code?: string;
          usercode?: string;
          interval: number;
        };

        const userCode = data.user_code ?? data.usercode ?? "";

        // Store session for polling
        const sessionId = randomBytes(16).toString("hex");
        await this.db.insert(setupSessions).values({
          integrationId: "codex",
          tenantId,
          state: sessionId,
          metadata: {
            deviceAuthId: data.device_auth_id,
            userCode,
            interval: data.interval,
          },
          expiresAt: new Date(Date.now() + 15 * 60 * 1000), // 15 min expiry
        });

        return reply.send({
          sessionId,
          userCode,
          verificationUrl: `${OPENAI_AUTH_BASE}/codex/device`,
          expiresIn: 900,
          interval: data.interval,
        });
      } catch (err) {
        log.error({ error: err }, "Device code start failed");
        return reply.status(500).send({ error: "Internal error" });
      }
    });

    // POST /api/admin/integrations/codex/device-code/poll
    app.post("/api/admin/integrations/codex/device-code/poll", async (request, reply) => {
      const body = request.body as { sessionId?: string; tenantId?: string };
      const sessionId = body?.sessionId;
      const log = logger.child({ integration: "codex", flow: "device-code-poll" });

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

      const metadata = session.metadata as {
        deviceAuthId?: string;
        userCode?: string;
      } | null;
      if (!metadata?.deviceAuthId || !metadata?.userCode) {
        return reply.status(400).send({ error: "Invalid session" });
      }

      try {
        // Step 2: Poll for authorization_code
        const pollResponse = await fetch(`${OPENAI_AUTH_BASE}/api/accounts/deviceauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            device_auth_id: metadata.deviceAuthId,
            user_code: metadata.userCode,
          }),
        });

        // 403 or 404 = authorization pending
        if (pollResponse.status === 403 || pollResponse.status === 404) {
          return reply.send({ status: "pending" });
        }

        if (!pollResponse.ok) {
          const errorBody = await pollResponse.text();
          log.error({ status: pollResponse.status, body: errorBody }, "Device code poll failed");
          return reply.send({ status: "error", error: "Token request failed" });
        }

        const pollData = (await pollResponse.json()) as {
          authorization_code?: string;
          code_verifier?: string;
          error?: string;
        };

        if (pollData.error) {
          return reply.send({ status: "error", error: pollData.error });
        }

        if (!pollData.authorization_code || !pollData.code_verifier) {
          return reply.send({ status: "error", error: "Missing authorization_code or code_verifier" });
        }

        // Step 3: Exchange authorization_code for access_token
        const tokenResponse = await fetch(`${OPENAI_AUTH_BASE}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: pollData.authorization_code,
            redirect_uri: `${OPENAI_AUTH_BASE}/deviceauth/callback`,
            client_id: OPENAI_CLIENT_ID,
            code_verifier: pollData.code_verifier,
          }).toString(),
        });

        if (!tokenResponse.ok) {
          const errorBody = await tokenResponse.text();
          log.error({ status: tokenResponse.status, body: errorBody }, "Token exchange failed");
          return reply.send({ status: "error", error: "Token exchange failed" });
        }

        const tokenData = (await tokenResponse.json()) as {
          access_token?: string;
          refresh_token?: string;
        };

        if (!tokenData.access_token) {
          return reply.send({ status: "error", error: "No access token received" });
        }

        // Store the token as credentials
        const credentials: Record<string, string> = {
          apiKey: tokenData.access_token,
          authMethod: "oauth",
        };
        if (tokenData.refresh_token) {
          credentials.refreshToken = tokenData.refresh_token;
        }

        if (this.credentialResolver) {
          await this.credentialResolver.store("codex", tenantId, credentials);
        }

        await this.db.delete(setupSessions).where(eq(setupSessions.state, sessionId));

        log.info({ tenantId }, "Codex device code flow completed");
        return reply.send({ status: "complete" });
      } catch (err) {
        log.error({ error: err }, "Device code poll failed");
        return reply.status(500).send({ error: "Poll failed" });
      }
    });

  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("codex", tenantId)
      : {};

    if (!creds.apiKey) {
      return {
        healthy: false,
        message: "Codex not configured — missing API key",
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const response = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${creds.apiKey}` },
      });

      if (response.ok) {
        return {
          healthy: true,
          message: "Codex connected — API key valid",
          details: { authMethod: creds.authMethod ?? "api_key" },
          checkedAt: new Date().toISOString(),
        };
      }

      return {
        healthy: false,
        message: `OpenAI API returned ${response.status}`,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        healthy: false,
        message: err instanceof Error ? err.message : "Health check failed",
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async validateCredentials(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }> {
    const apiKey = credentials.apiKey;
    if (!apiKey) {
      return { valid: false, error: "Missing API key" };
    }

    try {
      const response = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${apiKey}` },
      });

      return response.ok
        ? { valid: true }
        : { valid: false, error: `OpenAI API returned ${response.status}` };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : "Connection failed",
      };
    }
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("codex", tenantId);
    }
  }
}
