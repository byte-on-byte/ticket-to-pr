import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";

import type { Config } from "../config.js";
import { environmentConfigs } from "../db/schema.js";
import { EncryptionService } from "./encryption.js";

const SECRET_KEYS_BY_BACKEND: Record<string, string[]> = {
  ssh: ["private_key", "password", "passphrase", "privateKey"],
  e2b: ["api_key", "apiKey"],
  docker: [],
  local: [],
};

type EnvironmentSecretShape = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function getSecretKeysForBackend(backend: string): Set<string> {
  return new Set(SECRET_KEYS_BY_BACKEND[backend] ?? []);
}

export function splitEnvironmentConfig(
  backend: string,
  config: Record<string, unknown> = {},
): {
  publicConfig: Record<string, unknown>;
  secrets: EnvironmentSecretShape;
} {
  const secretKeys = getSecretKeysForBackend(backend);
  const publicConfig: Record<string, unknown> = {};
  const secrets: EnvironmentSecretShape = {};

  for (const [key, value] of Object.entries(config ?? {})) {
    if (secretKeys.has(key)) {
      if (value !== undefined && value !== null && value !== "") {
        secrets[key] = value;
      }
      continue;
    }
    publicConfig[key] = value;
  }

  return { publicConfig, secrets };
}

export function mergeEnvironmentConfig(
  publicConfig: Record<string, unknown> = {},
  secrets: EnvironmentSecretShape = {},
): Record<string, unknown> {
  return {
    ...publicConfig,
    ...secrets,
  };
}

export function redactEnvironmentConfigRecord(
  row: {
    backend: string;
    config: Record<string, unknown> | null;
    encryptedSecrets?: string | null;
  },
  secrets: EnvironmentSecretShape = {},
) {
  const secretKeys = Object.keys(secrets);
  return {
    ...row,
    config: row.config ?? {},
    hasStoredSecrets: secretKeys.length > 0 || !!row.encryptedSecrets,
    secretKeys,
  };
}

export class EnvironmentSecretsService {
  private encryption: EncryptionService | null;

  constructor(private config: Config) {
    this.encryption = config.ENCRYPTION_KEY
      ? new EncryptionService(config.ENCRYPTION_KEY)
      : null;
  }

  encryptSecrets(secrets: EnvironmentSecretShape): string | null {
    if (Object.keys(secrets).length === 0) {
      return null;
    }
    if (!this.encryption) {
      throw new Error("ENCRYPTION_KEY is required to store environment secrets");
    }
    return this.encryption.encrypt(JSON.stringify(secrets));
  }

  decryptSecrets(encryptedSecrets?: string | null): EnvironmentSecretShape {
    if (!encryptedSecrets) {
      return {};
    }
    if (!this.encryption) {
      throw new Error("ENCRYPTION_KEY is required to read environment secrets");
    }

    const parsed = JSON.parse(this.encryption.decrypt(encryptedSecrets));
    if (!isPlainRecord(parsed)) {
      throw new Error("Environment secrets must be a plain object");
    }
    return parsed;
  }

  async resolveMergedConfig(
    db: NodePgDatabase<any>,
    environmentConfigId: string,
  ): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select({
        backend: environmentConfigs.backend,
        config: environmentConfigs.config,
        encryptedSecrets: environmentConfigs.encryptedSecrets,
      })
      .from(environmentConfigs)
      .where(eq(environmentConfigs.id, environmentConfigId))
      .limit(1);

    if (!row) {
      return null;
    }

    return mergeEnvironmentConfig(
      (row.config ?? {}) as Record<string, unknown>,
      this.decryptSecrets(row.encryptedSecrets ?? null),
    );
  }
}
