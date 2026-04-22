import { describe, expect, it, vi } from "vitest";
import { IntegrationRegistry } from "./registry.js";
import {
  CredentialStoreUnavailableError,
  StoredCredentialsError,
} from "../services/credential-resolver.js";
import type { IntegrationProvider } from "./types.js";

function createProvider(): IntegrationProvider {
  return {
    manifest: {
      id: "codex",
      name: "Codex",
      description: "Codex runtime",
      icon: "codex",
      category: "coding_agent",
      setupMethods: ["api_key"],
      configFields: [],
    },
    initialize: vi.fn(),
    registerRoutes: vi.fn(),
    checkHealth: vi.fn(),
  };
}

describe("IntegrationRegistry", () => {
  it("keeps draft-only credentials in not_configured status", async () => {
    const registry = new IntegrationRegistry();
    const provider = createProvider();
    registry.register(provider);

    const credentialResolver = {
      resolve: vi.fn().mockResolvedValue({
        draftMode: "guided",
        draftStep: "3",
        draftGcpProjectId: "byteonbyte",
        draftOauthClientId: "client-id",
        draftOauthClientSecret: "client-secret",
      }),
    };

    const status = await registry.getStatus("codex", "tenant-1", credentialResolver as any);

    expect(status).toEqual(
      expect.objectContaining({
        id: "codex",
        status: "not_configured",
      }),
    );
    expect(provider.checkHealth).not.toHaveBeenCalled();
  });

  it("returns an error status for unreadable stored credentials", async () => {
    const registry = new IntegrationRegistry();
    const provider = createProvider();
    registry.register(provider);

    const credentialResolver = {
      resolve: vi.fn().mockRejectedValue(
        new StoredCredentialsError(
          "Stored credentials are unreadable. Reconfigure the integration.",
          { integrationId: "codex", tenantId: "tenant-1" },
        ),
      ),
    };

    const status = await registry.getStatus("codex", "tenant-1", credentialResolver as any);

    expect(status).toEqual(
      expect.objectContaining({
        id: "codex",
        status: "error",
        lastHealthCheck: expect.objectContaining({
          healthy: false,
          message: "Stored credentials are unreadable. Reconfigure the integration.",
          details: {
            reason: "stored_credentials_unreadable",
          },
        }),
      }),
    );
    expect(provider.checkHealth).not.toHaveBeenCalled();
  });

  it("rethrows unexpected resolver errors", async () => {
    const registry = new IntegrationRegistry();
    registry.register(createProvider());

    const credentialResolver = {
      resolve: vi.fn().mockRejectedValue(new Error("boom")),
    };

    await expect(
      registry.getStatus("codex", "tenant-1", credentialResolver as any),
    ).rejects.toThrow("boom");
  });

  it("returns an error status when the credential store is unavailable", async () => {
    const registry = new IntegrationRegistry();
    registry.register(createProvider());

    const credentialResolver = {
      resolve: vi.fn().mockRejectedValue(
        new CredentialStoreUnavailableError(
          "Stored credentials could not be loaded. Check database connectivity.",
        ),
      ),
    };

    const status = await registry.getStatus("codex", "tenant-1", credentialResolver as any);

    expect(status).toEqual(
      expect.objectContaining({
        id: "codex",
        status: "error",
        lastHealthCheck: expect.objectContaining({
          healthy: false,
          message: "Stored credentials could not be loaded. Check database connectivity.",
          details: {
            reason: "credential_store_unavailable",
          },
        }),
      }),
    );
  });
});
