import { z } from "zod";

const configSchema = z.object({
  // Redis
  REDIS_HOST: z.string().default("localhost"),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().default(""),

  // PostgreSQL
  DATABASE_URL: z.string(),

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
  SERVICE_BASE_URL: z.string().optional(), // e.g., https://your-domain.com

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
  return configSchema.parse(process.env);
}
