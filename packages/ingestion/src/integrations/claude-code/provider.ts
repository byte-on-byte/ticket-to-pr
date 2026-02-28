import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  IntegrationProvider,
  IntegrationManifest,
  HealthCheckResult,
} from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { logger } from "../../shared/logger.js";

export class ClaudeCodeProvider implements IntegrationProvider {
  readonly manifest: IntegrationManifest = {
    id: "claude_code",
    name: "Claude Code",
    description:
      "Anthropic Claude Code agent. Supports API key or OAuth (Pro/Max subscription) auth.",
    icon: "claude_code",
    category: "coding_agent",
    setupMethods: ["api_key", "oauth"],
    configFields: [
      {
        key: "apiKey",
        label: "Anthropic API Key",
        type: "password",
        required: false,
        placeholder: "sk-ant-...",
        helpText: "Generate at console.anthropic.com (for API key auth)",
      },
      {
        key: "accessToken",
        label: "OAuth Access Token",
        type: "password",
        required: false,
        placeholder: "sk-ant-oat01-...",
        helpText: "From Claude Pro/Max subscription (for OAuth auth)",
      },
      {
        key: "refreshToken",
        label: "OAuth Refresh Token",
        type: "password",
        required: false,
        placeholder: "sk-ant-ort01-...",
        helpText: "Used to auto-refresh expired access tokens",
      },
      {
        key: "expiresAt",
        label: "Token Expiry (Unix timestamp)",
        type: "text",
        required: false,
        placeholder: "1709251200",
        helpText: "When the access token expires",
      },
      {
        key: "authMethod",
        label: "Auth Method",
        type: "text",
        required: false,
        placeholder: "api_key",
        helpText: "api_key or oauth",
      },
      {
        key: "model",
        label: "Model",
        type: "text",
        required: false,
        placeholder: "claude-sonnet-4-6",
        helpText: "Optional model override",
      },
    ],
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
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

  registerRoutes(_app: FastifyInstance): void {
    // No custom routes — API key only
  }

  async checkHealth(tenantId: string): Promise<HealthCheckResult> {
    const creds = this.credentialResolver
      ? await this.credentialResolver.resolve("claude_code", tenantId)
      : {};

    // OAuth auth path — check token presence and expiry without burning quota
    if (creds.authMethod === "oauth") {
      if (!creds.accessToken) {
        return {
          healthy: false,
          message: "Claude Code OAuth not configured — missing access token",
          checkedAt: new Date().toISOString(),
        };
      }
      if (!creds.refreshToken) {
        return {
          healthy: false,
          message: "Claude Code OAuth missing refresh token — cannot auto-renew",
          checkedAt: new Date().toISOString(),
        };
      }
      // Check expiry
      const expiresAt = creds.expiresAt ? parseInt(creds.expiresAt, 10) : 0;
      const now = Math.floor(Date.now() / 1000);
      if (expiresAt > 0 && expiresAt < now) {
        return {
          healthy: true,
          message: "Claude Code OAuth configured — token expired but refresh token available",
          checkedAt: new Date().toISOString(),
        };
      }
      return {
        healthy: true,
        message: "Claude Code OAuth configured — token valid",
        checkedAt: new Date().toISOString(),
      };
    }

    // API key auth path
    if (!creds.apiKey) {
      return {
        healthy: false,
        message: "Claude Code not configured — missing API key",
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": creds.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: creds.model || "claude-sonnet-4-6",
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        }),
      });

      if (response.ok || response.status === 200) {
        return {
          healthy: true,
          message: "Claude Code connected — API key valid",
          checkedAt: new Date().toISOString(),
        };
      }

      // 401 = invalid key, anything else = API reachable but issue
      if (response.status === 401) {
        return {
          healthy: false,
          message: "Invalid Anthropic API key",
          checkedAt: new Date().toISOString(),
        };
      }

      return {
        healthy: true,
        message: `Claude Code API reachable (status ${response.status})`,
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
    // OAuth validation — check token prefixes without making API calls
    if (credentials.authMethod === "oauth") {
      const accessToken = credentials.accessToken;
      const refreshToken = credentials.refreshToken;

      if (!accessToken) {
        return { valid: false, error: "Missing OAuth access token" };
      }
      if (!refreshToken) {
        return { valid: false, error: "Missing OAuth refresh token" };
      }
      if (!accessToken.startsWith("sk-ant-oat01-")) {
        return { valid: false, error: "Invalid access token format (expected sk-ant-oat01-... prefix)" };
      }
      if (!refreshToken.startsWith("sk-ant-ort01-")) {
        return { valid: false, error: "Invalid refresh token format (expected sk-ant-ort01-... prefix)" };
      }
      return { valid: true };
    }

    // API key validation
    const apiKey = credentials.apiKey;
    if (!apiKey) {
      return { valid: false, error: "Missing API key" };
    }

    try {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: credentials.model || "claude-sonnet-4-6",
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        }),
      });

      if (response.ok) return { valid: true };
      if (response.status === 401) return { valid: false, error: "Invalid API key" };

      // Other statuses (429 rate limit, etc.) still mean the key is valid
      return { valid: true };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : "Connection failed",
      };
    }
  }

  async disconnect(tenantId: string): Promise<void> {
    if (this.credentialResolver) {
      await this.credentialResolver.delete("claude_code", tenantId);
    }
  }
}
