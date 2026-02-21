import { describe, it, expect, vi, beforeEach } from "vitest";
import { CredentialResolver } from "./credential-resolver.js";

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
});
