import { describe, it, expect, vi, beforeEach } from "vitest";
import { EncryptionService } from "./encryption.js";
import {
  CredentialResolver,
  CredentialStoreUnavailableError,
  StoredCredentialsError,
} from "./credential-resolver.js";

// Mock the DB and schema
const mockSelect = vi.fn();
const mockFrom = vi.fn();
const mockWhere = vi.fn();
const mockLimit = vi.fn();
const mockInsert = vi.fn();
const mockValues = vi.fn();
const mockOnConflictDoUpdate = vi.fn();
const mockDelete = vi.fn();
const mockDeleteWhere = vi.fn();

const mockDb = {
  select: mockSelect,
  insert: mockInsert,
  delete: mockDelete,
} as any;

vi.mock("../db/schema.js", () => ({
  integrationConfigs: {
    integrationId: "integration_id",
    tenantId: "tenant_id",
    encryptedCredentials: "encrypted_credentials",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: (a: any, b: any) => ({ field: a, value: b }),
  and: (...conditions: any[]) => ({ and: conditions }),
}));

describe("CredentialResolver", () => {
  const TEST_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  beforeEach(() => {
    vi.clearAllMocks();

    // Chain: select() -> from() -> where() -> limit() -> [rows]
    mockSelect.mockReturnValue({ from: mockFrom });
    mockFrom.mockReturnValue({ where: mockWhere });
    mockWhere.mockReturnValue({ limit: mockLimit });
    mockLimit.mockResolvedValue([]);

    // Chain: insert() -> values() -> onConflictDoUpdate()
    mockInsert.mockReturnValue({ values: mockValues });
    mockValues.mockReturnValue({ onConflictDoUpdate: mockOnConflictDoUpdate });
    mockOnConflictDoUpdate.mockResolvedValue(undefined);

    // Chain: delete() -> where()
    mockDelete.mockReturnValue({ where: mockDeleteWhere });
    mockDeleteWhere.mockResolvedValue(undefined);
  });

  it("falls back to env vars when no ENCRYPTION_KEY is set", async () => {
    const config = {
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY_PATH: "/path/to/key.pem",
      GITHUB_APP_WEBHOOK_SECRET: "secret",
    } as any;

    const resolver = new CredentialResolver(mockDb, config);
    const creds = await resolver.resolve("github", "tenant-1");

    expect(creds).toEqual({
      appId: "12345",
      privateKeyPath: "/path/to/key.pem",
      webhookSecret: "secret",
    });
  });

  it("returns empty object for unconfigured integration", async () => {
    const config = {} as any;
    const resolver = new CredentialResolver(mockDb, config);
    const creds = await resolver.resolve("zendesk", "tenant-1");

    expect(creds).toEqual({});
  });

  it("picks only defined env vars (skips undefined)", async () => {
    const config = {
      ZENDESK_SUBDOMAIN: "acme",
      ZENDESK_EMAIL: undefined,
      ZENDESK_API_TOKEN: undefined,
      ZENDESK_WEBHOOK_SECRET: "whsec",
    } as any;

    const resolver = new CredentialResolver(mockDb, config);
    const creds = await resolver.resolve("zendesk", "tenant-1");

    expect(creds).toEqual({
      subdomain: "acme",
      webhookSecret: "whsec",
    });
  });

  it("resolves GChat env vars", async () => {
    const config = {
      GCHAT_WEBHOOK_TOKEN: "tok",
      GCHAT_SERVICE_ACCOUNT_KEY_PATH: "/path/sa.json",
    } as any;

    const resolver = new CredentialResolver(mockDb, config);
    const creds = await resolver.resolve("gchat", "tenant-1");

    expect(creds).toEqual({
      webhookToken: "tok",
      serviceAccountKeyPath: "/path/sa.json",
    });
  });

  it("hasCredentials returns true when env vars exist", async () => {
    const config = {
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY_PATH: "/key.pem",
    } as any;

    const resolver = new CredentialResolver(mockDb, config);
    const has = await resolver.hasCredentials("github", "t1");

    expect(has).toBe(true);
  });

  it("hasCredentials returns false for empty config", async () => {
    const config = {} as any;
    const resolver = new CredentialResolver(mockDb, config);
    const has = await resolver.hasCredentials("github", "t1");

    expect(has).toBe(false);
  });

  it("prefers stored DB credentials over env vars", async () => {
    const encryption = new EncryptionService(TEST_KEY);
    mockLimit.mockResolvedValue([
      {
        encryptedCredentials: encryption.encrypt(JSON.stringify({ apiKey: "db-key" })),
      },
    ]);

    const config = {
      ENCRYPTION_KEY: TEST_KEY,
      CODEX_API_KEY: "env-key",
    } as any;

    const resolver = new CredentialResolver(mockDb, config);
    const creds = await resolver.resolve("codex", "tenant-1");

    expect(creds).toEqual({ apiKey: "db-key" });
  });

  it("throws when stored credentials exist but ENCRYPTION_KEY is missing", async () => {
    mockLimit.mockResolvedValue([{ encryptedCredentials: "opaque" }]);

    const resolver = new CredentialResolver(mockDb, {} as any);
    const promise = resolver.resolve("codex", "tenant-1");

    await expect(promise).rejects.toBeInstanceOf(StoredCredentialsError);
    await expect(promise).rejects.toThrow(
      "Stored credentials exist but ENCRYPTION_KEY is not configured.",
    );
  });

  it("throws when stored credentials cannot be decrypted", async () => {
    const otherEncryption = new EncryptionService(
      "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    );
    mockLimit.mockResolvedValue([
      {
        encryptedCredentials: otherEncryption.encrypt(JSON.stringify({ apiKey: "db-key" })),
      },
    ]);

    const resolver = new CredentialResolver(mockDb, { ENCRYPTION_KEY: TEST_KEY } as any);
    const promise = resolver.resolve("codex", "tenant-1");

    await expect(promise).rejects.toBeInstanceOf(StoredCredentialsError);
    await expect(promise).rejects.toThrow(
      "Stored credentials are unreadable. Reconfigure the integration.",
    );
  });

  it("throws when stored credentials are malformed", async () => {
    mockLimit.mockResolvedValue([{ encryptedCredentials: "not-base64" }]);

    const resolver = new CredentialResolver(mockDb, { ENCRYPTION_KEY: TEST_KEY } as any);
    const promise = resolver.resolve("codex", "tenant-1");

    await expect(promise).rejects.toBeInstanceOf(StoredCredentialsError);
    await expect(promise).rejects.toThrow(
      "Stored credentials are unreadable. Reconfigure the integration.",
    );
  });

  it("throws when decrypted credentials are not a string map", async () => {
    const encryption = new EncryptionService(TEST_KEY);
    mockLimit.mockResolvedValue([
      {
        encryptedCredentials: encryption.encrypt(JSON.stringify({ apiKey: 123 })),
      },
    ]);

    const resolver = new CredentialResolver(mockDb, { ENCRYPTION_KEY: TEST_KEY } as any);
    const promise = resolver.resolve("codex", "tenant-1");

    await expect(promise).rejects.toBeInstanceOf(StoredCredentialsError);
    await expect(promise).rejects.toThrow(
      "Stored credentials are unreadable. Reconfigure the integration.",
    );
  });

  it("throws a store-unavailable error when the DB lookup fails", async () => {
    mockLimit.mockRejectedValue(new Error("database offline"));

    const resolver = new CredentialResolver(mockDb, { ENCRYPTION_KEY: TEST_KEY } as any);
    const promise = resolver.resolve("codex", "tenant-1");

    await expect(promise).rejects.toBeInstanceOf(CredentialStoreUnavailableError);
    await expect(promise).rejects.toThrow(
      "Stored credentials could not be loaded. Check database connectivity.",
    );
  });
});
