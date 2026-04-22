import { z } from "zod";

const configSchema = z.object({
  // Redis
  REDIS_HOST: z.string().default("localhost"),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().default(""),

  // Redis (onboarding shorthand — parsed into REDIS_HOST/REDIS_PORT)
  TTPR_REDIS_URI: z.string().optional(),

  // PostgreSQL
  DATABASE_URL: z.string().optional(),
  TTPR_POSTGRES_URI: z.string().optional(),

  // Zendesk
  ZENDESK_SUBDOMAIN: z.string().optional(),
  ZENDESK_EMAIL: z.string().optional(),
  ZENDESK_API_TOKEN: z.string().optional(),
  ZENDESK_WEBHOOK_SECRET: z.string().optional(),
  ZENDESK_TENANT_ID: z.string().optional(),

  // Google Chat
  GCHAT_WEBHOOK_TOKEN: z.string().optional(),
  GCHAT_SERVICE_ACCOUNT_KEY_PATH: z.string().optional(),
  GCHAT_OAUTH_CLIENT_ID: z.string().optional(),
  GCHAT_OAUTH_CLIENT_SECRET: z.string().optional(),
  GCHAT_OAUTH_REFRESH_TOKEN: z.string().optional(),
  GCHAT_OAUTH_ACCESS_TOKEN: z.string().optional(),
  GCHAT_TENANT_ID: z.string().optional(),

  // Slack
  SLACK_BOT_TOKEN: z.string().optional(),
  SLACK_SIGNING_SECRET: z.string().optional(),
  SLACK_TENANT_ID: z.string().optional(),

  // GitHub App
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().optional(),
  GITHUB_APP_INSTALLATION_ID: z.coerce.number().optional(), // deprecated: use per-tenant installation IDs
  GITHUB_APP_WEBHOOK_SECRET: z.string().optional(),

  // Anthropic
  ANTHROPIC_API_KEY: z.string().optional(),

  // OpenAI (for image description)
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-4o"),

  // Coding agent
  CODING_AGENT: z.string().optional(), // "codex", "claude", or "opencode"
  CODEX_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY_AGENT: z.string().optional(), // For Claude Code agent (separate from general ANTHROPIC_API_KEY)
  OPENCODE_API_KEY: z.string().optional(),

  // Claude Code OAuth (Pro/Max subscription auth)
  CLAUDE_CODE_OAUTH_TOKEN: z.string().optional(),
  CLAUDE_CODE_OAUTH_REFRESH_TOKEN: z.string().optional(),
  CLAUDE_CODE_OAUTH_EXPIRES_AT: z.string().optional(),

  // Admin / Integration Onboarding
  ENCRYPTION_KEY: z.string().optional(), // 64-char hex string for AES-256-GCM
  ADMIN_API_KEY: z.string().optional(),
  ADMIN_AUTH_MODE: z
    .enum(["disabled", "api_key", "proxy_header", "hybrid"])
    .optional(),
  ADMIN_SESSION_SECRET: z.string().optional(),
  ADMIN_PROXY_EMAIL_HEADER: z.string().default("x-forwarded-email"),
  ADMIN_PROXY_NAME_HEADER: z.string().default("x-forwarded-name"),
  ADMIN_PLATFORM_ADMIN_EMAILS: z.string().optional(),
  SERVICE_BASE_URL: z.string().optional(), // e.g., https://your-domain.com

  // Google Chat webhook verification
  GCHAT_AUTH_AUDIENCE: z.string().optional(),
  ALLOW_INSECURE_GCHAT_WEBHOOK_TOKEN: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ALLOW_INSECURE_ZENDESK_WEBHOOK_TOKEN: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // Environment backends (non-interactive setup)
  DEFAULT_ENVIRONMENT_BACKEND: z.string().optional(), // local, docker, ssh, e2b
  SSH_HOST: z.string().optional(),
  SSH_PORT: z.coerce.number().optional(),
  SSH_USERNAME: z.string().optional(),
  SSH_PRIVATE_KEY_PATH: z.string().optional(),
  E2B_API_KEY: z.string().optional(),
  E2B_TEMPLATE_ID: z.string().optional(),
  DOCKER_IMAGE: z.string().optional(),
  DOCKER_MEMORY_MB: z.coerce.number().optional(),

  // Agent execution
  AGENT_TIMEOUT_SECONDS: z.coerce.number().default(1800),

  // Feature flags
  ENABLE_FOLLOW_UPS: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  ENABLE_PHASE1_RUNTIME_V2: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ENABLE_EVENT_JOURNAL_V1: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ENABLE_RUN_EXPLORER_V2: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ENABLE_CODEX_ONLY_ONBOARDING_V1: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  CODEX_HOME_TEMPLATE: z.string().default(""),
  CODEX_BUNDLE_HOME: z.string().default(""),

  // Service
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(): Config {
  const raw = configSchema.parse(process.env);

  // Resolve TTPR_POSTGRES_URI → DATABASE_URL
  if (!raw.DATABASE_URL && raw.TTPR_POSTGRES_URI) {
    (raw as Record<string, unknown>).DATABASE_URL = raw.TTPR_POSTGRES_URI;
  }

  // Resolve TTPR_REDIS_URI → REDIS_HOST / REDIS_PORT / REDIS_PASSWORD
  if (raw.TTPR_REDIS_URI) {
    const parsed = parseTtprRedisUri(raw.TTPR_REDIS_URI);
    if (parsed) {
      (raw as Record<string, unknown>).REDIS_HOST = parsed.host;
      (raw as Record<string, unknown>).REDIS_PORT = parsed.port;
      if (parsed.password) (raw as Record<string, unknown>).REDIS_PASSWORD = parsed.password;
    }
  }

  return raw;
}

/**
 * Load config in "setup mode" where DATABASE_URL may not yet exist.
 * Returns a partial config that won't throw on missing DATABASE_URL.
 */
export function loadConfigForSetup(): Config {
  return loadConfig();
}

/**
 * Parse a redis:// URI into host, port, password.
 */
export function parseTtprRedisUri(uri: string): { host: string; port: number; password?: string } | null {
  try {
    const url = new URL(uri);
    return {
      host: url.hostname || "localhost",
      port: parseInt(url.port || "6379", 10),
      password: url.password || undefined,
    };
  } catch {
    return null;
  }
}
