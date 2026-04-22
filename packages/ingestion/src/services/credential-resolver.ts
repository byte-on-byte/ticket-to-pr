import { eq, and } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { IntegrationId } from "../integrations/types.js";
import type { Config } from "../config.js";
import { integrationConfigs } from "../db/schema.js";
import { EncryptionService } from "./encryption.js";
import { logger } from "../shared/logger.js";

type StoredCredentialsErrorOptions = {
  integrationId: IntegrationId;
  tenantId: string;
  cause?: unknown;
};

export class StoredCredentialsError extends Error {
  readonly integrationId: IntegrationId;
  readonly tenantId: string;
  override readonly cause?: unknown;

  constructor(message: string, options: StoredCredentialsErrorOptions) {
    super(message);
    this.name = "StoredCredentialsError";
    this.integrationId = options.integrationId;
    this.tenantId = options.tenantId;
    this.cause = options.cause;
  }
}

export function isStoredCredentialsError(
  error: unknown,
): error is StoredCredentialsError {
  return error instanceof StoredCredentialsError;
}

export class CredentialStoreUnavailableError extends Error {
  override readonly cause?: unknown;

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = "CredentialStoreUnavailableError";
    this.cause = options.cause;
  }
}

export function isCredentialStoreUnavailableError(
  error: unknown,
): error is CredentialStoreUnavailableError {
  return error instanceof CredentialStoreUnavailableError;
}

function isCredentialMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  return Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * Resolves credentials from encrypted DB storage with env var fallback.
 * DB credentials take priority; env vars are only used when no DB row exists.
 */
export class CredentialResolver {
  private encryption: EncryptionService | null;

  constructor(
    private db: NodePgDatabase<any>,
    private config: Config,
  ) {
    this.encryption = config.ENCRYPTION_KEY
      ? new EncryptionService(config.ENCRYPTION_KEY)
      : null;
  }

  /**
   * Resolve credentials for an integration, checking DB first then env vars.
   */
  async resolve(
    integrationId: IntegrationId,
    tenantId: string,
  ): Promise<Record<string, string>> {
    // Try DB first
    const dbCreds = await this.loadFromDb(integrationId, tenantId);
    if (dbCreds && Object.keys(dbCreds).length > 0) {
      return dbCreds;
    }

    // Fall back to env vars
    return this.loadFromEnv(integrationId);
  }

  /**
   * Resolve credentials from encrypted DB storage only.
   * This is useful for onboarding drafts where env var fallback would blur
   * the difference between persisted tenant state and host-level defaults.
   */
  async resolveStored(
    integrationId: IntegrationId,
    tenantId: string,
  ): Promise<Record<string, string>> {
    const dbCreds = await this.loadFromDb(integrationId, tenantId);
    return dbCreds ?? {};
  }

  /**
   * Store credentials encrypted in the DB.
   */
  async store(
    integrationId: IntegrationId,
    tenantId: string,
    credentials: Record<string, string>,
  ): Promise<void> {
    if (!this.encryption) {
      throw new Error(
        "ENCRYPTION_KEY is required to store credentials in the database",
      );
    }

    const encrypted = this.encryption.encrypt(JSON.stringify(credentials));

    await this.db
      .insert(integrationConfigs)
      .values({
        integrationId,
        tenantId,
        encryptedCredentials: encrypted,
        configuredAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [integrationConfigs.integrationId, integrationConfigs.tenantId],
        set: {
          encryptedCredentials: encrypted,
          configuredAt: new Date(),
          updatedAt: new Date(),
        },
      });

    logger.info({ integrationId, tenantId }, "Credentials stored");
  }

  /**
   * Delete stored credentials for an integration.
   */
  async delete(
    integrationId: IntegrationId,
    tenantId: string,
  ): Promise<void> {
    await this.db
      .delete(integrationConfigs)
      .where(
        and(
          eq(integrationConfigs.integrationId, integrationId),
          eq(integrationConfigs.tenantId, tenantId),
        ),
      );

    logger.info({ integrationId, tenantId }, "Credentials deleted");
  }

  /**
   * Check if credentials exist for an integration (DB or env).
   */
  async hasCredentials(
    integrationId: IntegrationId,
    tenantId: string,
  ): Promise<boolean> {
    const creds = await this.resolve(integrationId, tenantId);
    return Object.keys(creds).length > 0;
  }

  private async loadFromDb(
    integrationId: IntegrationId,
    tenantId: string,
  ): Promise<Record<string, string> | null> {
    let row: { encryptedCredentials: string } | undefined;
    try {
      [row] = await this.db
        .select({ encryptedCredentials: integrationConfigs.encryptedCredentials })
        .from(integrationConfigs)
        .where(
          and(
            eq(integrationConfigs.integrationId, integrationId),
            eq(integrationConfigs.tenantId, tenantId),
          ),
        )
        .limit(1);
    } catch (err) {
      logger.warn(
        { integrationId, tenantId, error: err },
        "Failed to read stored credentials from DB",
      );
      throw new CredentialStoreUnavailableError(
        "Stored credentials could not be loaded. Check database connectivity.",
        { cause: err },
      );
    }

    if (!row?.encryptedCredentials) {
      return null;
    }

    if (!this.encryption) {
      throw new StoredCredentialsError(
        "Stored credentials exist but ENCRYPTION_KEY is not configured.",
        { integrationId, tenantId },
      );
    }

    try {
      const decrypted = this.encryption.decrypt(row.encryptedCredentials);
      const parsed = JSON.parse(decrypted) as unknown;

      if (!isCredentialMap(parsed)) {
        throw new Error("Stored credentials must be a string map");
      }

      return parsed;
    } catch (err) {
      logger.warn(
        { integrationId, tenantId, error: err },
        "Stored credentials are unreadable",
      );
      throw new StoredCredentialsError(
        "Stored credentials are unreadable. Reconfigure the integration.",
        { integrationId, tenantId, cause: err },
      );
    }
  }

  private loadFromEnv(integrationId: IntegrationId): Record<string, string> {
    switch (integrationId) {
      case "github":
        return this.pickDefined({
          appId: this.config.GITHUB_APP_ID,
          privateKeyPath: this.config.GITHUB_APP_PRIVATE_KEY_PATH,
          webhookSecret: this.config.GITHUB_APP_WEBHOOK_SECRET,
          installationId: this.config.GITHUB_APP_INSTALLATION_ID?.toString(),
        });
      case "zendesk":
        return this.pickDefined({
          subdomain: this.config.ZENDESK_SUBDOMAIN,
          email: this.config.ZENDESK_EMAIL,
          apiToken: this.config.ZENDESK_API_TOKEN,
          webhookSecret: this.config.ZENDESK_WEBHOOK_SECRET,
        });
      case "gchat":
        return this.pickDefined({
          webhookToken: this.config.GCHAT_WEBHOOK_TOKEN,
          serviceAccountKeyPath: this.config.GCHAT_SERVICE_ACCOUNT_KEY_PATH,
          oauthClientId: this.config.GCHAT_OAUTH_CLIENT_ID,
          oauthClientSecret: this.config.GCHAT_OAUTH_CLIENT_SECRET,
          oauthRefreshToken: this.config.GCHAT_OAUTH_REFRESH_TOKEN,
        });
      case "slack":
        return this.pickDefined({
          botToken: this.config.SLACK_BOT_TOKEN,
          signingSecret: this.config.SLACK_SIGNING_SECRET,
        });
      case "codex":
        return this.pickDefined({
          apiKey: this.config.CODEX_API_KEY ?? this.config.OPENAI_API_KEY,
        });
      case "claude_code": {
        // OAuth takes priority over API key
        if (this.config.CLAUDE_CODE_OAUTH_TOKEN) {
          return this.pickDefined({
            authMethod: "oauth",
            accessToken: this.config.CLAUDE_CODE_OAUTH_TOKEN,
            refreshToken: this.config.CLAUDE_CODE_OAUTH_REFRESH_TOKEN,
            expiresAt: this.config.CLAUDE_CODE_OAUTH_EXPIRES_AT,
          });
        }
        return this.pickDefined({
          apiKey: this.config.ANTHROPIC_API_KEY_AGENT ?? this.config.ANTHROPIC_API_KEY,
        });
      }
      case "opencode":
        return this.pickDefined({
          apiKey: this.config.OPENCODE_API_KEY,
        });
      case "openai":
        return this.pickDefined({
          apiKey: this.config.OPENAI_API_KEY,
        });
      default:
        return {};
    }
  }

  private pickDefined(
    obj: Record<string, string | undefined>,
  ): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined && value !== "") {
        result[key] = value;
      }
    }
    return result;
  }
}
