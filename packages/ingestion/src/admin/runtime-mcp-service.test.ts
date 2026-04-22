import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ensureManagedRuntimeMcpServersInstalled,
  getRuntimeMcpCatalog,
  installRuntimeMcpServer,
  searchRuntimeMcpRegistry,
} from "./runtime-mcp-service.js";

function createConfig(overrides: Record<string, unknown> = {}) {
  return {
    CODEX_HOME_TEMPLATE: "",
    CODEX_BUNDLE_HOME: "",
    ...overrides,
  } as any;
}

describe("runtime MCP catalog", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("merges installed MCP servers with featured presets", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-mcp-managed-"));
    const codexHome = mkdtempSync(join(tmpdir(), "codex-mcp-template-"));
    mkdirSync(join(managedHome, "mcp-servers"), { recursive: true });
    writeFileSync(
      join(managedHome, "mcp-servers", "internal-docs.json"),
      JSON.stringify({
        slug: "internal-docs",
        displayName: "Internal Docs",
        description: "Private docs MCP",
        transport: "http",
        config: {
          url: "https://docs.example.test/mcp",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(codexHome, "config.toml"),
      '[mcp_servers.configuredDocs]\nurl = "https://configured.example.test/mcp"\n',
      "utf8",
    );

    const catalog = await getRuntimeMcpCatalog(
      null,
      createConfig({
        CODEX_HOME_TEMPLATE: codexHome,
        CODEX_BUNDLE_HOME: managedHome,
      }),
      "tenant-acme",
    );

    expect(catalog).toEqual(expect.arrayContaining([
      expect.objectContaining({
        slug: "internal-docs",
        installState: "installed",
        source: "managed",
      }),
      expect.objectContaining({
        slug: "configuredDocs",
        installState: "installed",
        source: "configured_home",
      }),
      expect.objectContaining({
        slug: "openaiDeveloperDocs",
        installState: "available",
        source: "openai_preset",
      }),
    ]));
  });

  it("installs a custom MCP server definition into the managed Codex home", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-mcp-install-"));
    const codexHome = mkdtempSync(join(tmpdir(), "codex-mcp-template-install-"));

    const installed = await installRuntimeMcpServer(
      null,
      createConfig({
        CODEX_HOME_TEMPLATE: codexHome,
        CODEX_BUNDLE_HOME: managedHome,
      }),
      {
        tenantId: "tenant-acme",
        sourceType: "custom",
        definition: {
          slug: "internal-docs",
          displayName: "Internal Docs",
          description: "Private docs MCP",
          transport: "http",
          config: {
            url: "https://docs.example.test/mcp",
            headers: {
              Authorization: "Bearer test-token",
            },
          },
        },
      },
    );

    expect(installed).toEqual(expect.objectContaining({
      slug: "internal-docs",
      source: "custom",
      installState: "installed",
    }));
    expect(existsSync(join(managedHome, "mcp-servers", "internal-docs.json"))).toBe(true);
    expect(
      JSON.parse(readFileSync(join(managedHome, "mcp-servers", "internal-docs.json"), "utf8")),
    ).toMatchObject({
      slug: "internal-docs",
      config: {
        url: "https://docs.example.test/mcp",
      },
    });
    expect(existsSync(join(codexHome, "mcp-servers", "internal-docs.json"))).toBe(false);
  });

  it("promotes selected MCP servers from the configured Codex home into the managed home", async () => {
    const managedHome = mkdtempSync(join(tmpdir(), "codex-mcp-promote-managed-"));
    const codexHome = mkdtempSync(join(tmpdir(), "codex-mcp-promote-template-"));
    writeFileSync(
      join(codexHome, "config.toml"),
      '[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp", "--headless"]\n',
      "utf8",
    );

    await ensureManagedRuntimeMcpServersInstalled(
      null,
      createConfig({
        CODEX_HOME_TEMPLATE: codexHome,
        CODEX_BUNDLE_HOME: managedHome,
      }),
      {
        tenantId: "tenant-acme",
        mcpServers: ["playwright"],
      },
    );

    expect(existsSync(join(managedHome, "mcp-servers", "playwright.json"))).toBe(true);
    expect(
      JSON.parse(readFileSync(join(managedHome, "mcp-servers", "playwright.json"), "utf8")),
    ).toMatchObject({
      slug: "playwright",
      config: {
        command: "npx",
      },
    });
  });

  it("searches the official MCP registry and returns installable MCP definitions", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({
      servers: [
        {
          server: {
            name: "io.github.example/playwright-mcp",
            description: "Playwright tools for MCP",
            repository: { url: "https://github.com/example/playwright-mcp" },
            packages: [
              {
                registryType: "npm",
                identifier: "@example/playwright-mcp",
                version: "1.2.3",
                transport: { type: "stdio" },
              },
            ],
          },
        },
      ],
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    const results = await searchRuntimeMcpRegistry("playwright");

    expect(results).toEqual([
      expect.objectContaining({
        slug: "playwright-mcp",
        source: "mcp_registry",
        installState: "available",
        metadata: expect.objectContaining({
          definition: expect.objectContaining({
            slug: "playwright-mcp",
            transport: "stdio",
            config: {
              command: "npx",
              args: ["-y", "@example/playwright-mcp@1.2.3"],
            },
          }),
        }),
      }),
    ]);
  });
});
