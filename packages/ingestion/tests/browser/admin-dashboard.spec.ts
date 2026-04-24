import { expect, test } from "@playwright/test";

import { mockApi } from "../support/mocks.js";

async function mockAdminBootstrap(page, options = {}) {
  const {
    featureFlags = {},
    integrations = [],
    activeCodingAgent = null,
    setupProgress = {
      completed: 4,
      total: 4,
      steps: [],
    },
  } = options;

  await mockApi(page, "**/api/admin/config", {
    serviceBaseUrl: "http://127.0.0.1:4173",
    featureFlags: {
      phase1RuntimeV2: !!featureFlags.phase1RuntimeV2,
      codexOnlyOnboardingV1: !!featureFlags.codexOnlyOnboardingV1,
    },
  });
  await mockApi(page, "**/api/admin/integrations", integrations);
  await mockApi(page, "**/api/admin/coding-agent", {
    activeCodingAgent,
  });
  await mockApi(page, "**/api/admin/setup-progress", setupProgress);
}

test("shows codex runtime profiles on the agents tab", async ({ page }) => {
  await mockAdminBootstrap(page, {
    featureFlags: {
      phase1RuntimeV2: true,
      codexOnlyOnboardingV1: true,
    },
    integrations: [
      {
        id: "codex",
        status: "connected",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
      {
        id: "claude_code",
        status: "connected",
        manifest: {
          id: "claude_code",
          name: "Claude Code",
          description: "Anthropic Claude Code",
          category: "coding_agent",
        },
      },
    ],
    activeCodingAgent: "codex",
    setupProgress: {
      completed: 4,
      total: 4,
      steps: [],
    },
  });
  await mockApi(page, "**/api/admin/runtime/catalog", {
    runtimeFamily: "codex",
    skills: [{ slug: "using-superpowers", name: "using-superpowers" }],
    mcpServers: [
      { slug: "openaiDeveloperDocs", name: "OpenAI Developer Docs", source: "openai_preset", installState: "available" },
    ],
  });
  await mockApi(page, "**/api/admin/runtime/profiles", [
    {
      id: "profile-1",
      tenantId: "default",
      profileKey: "default",
      description: "Primary runtime",
      isDefault: true,
      content: {
        runtimeFamily: "codex",
        model: "gpt-5-codex",
        skillBundles: ["using-superpowers"],
        mcpServers: [],
        observabilityPolicy: {
          workflowEvents: true,
          workflowArtifacts: true,
        },
      },
    },
  ]);

  await page.goto("/admin/?tab=agents");

  await expect(page.getByTestId("runtime-profiles-panel")).toBeVisible();
  await expect(page.getByTestId("runtime-profile-row-default")).toBeVisible();
  await expect(page.getByTestId("runtime-profile-form")).toBeVisible();
  await expect(page.getByTestId("agent-card-codex")).toBeVisible();
  await expect(page.getByTestId("agent-card-claude_code")).toHaveCount(0);
});

test("shows runtime onboarding guidance when no default codex profile exists", async ({ page }) => {
  await mockAdminBootstrap(page, {
    featureFlags: {
      phase1RuntimeV2: true,
      codexOnlyOnboardingV1: true,
    },
    integrations: [
      {
        id: "codex",
        status: "not_configured",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
    ],
    setupProgress: {
      completed: 1,
      total: 4,
      steps: [
        { key: "github", label: "Connect GitHub App", done: true, tab: "github" },
        { key: "runtime", label: "Choose Codex skills & MCPs", done: false, tab: "agents" },
        { key: "agent", label: "Configure a coding agent", done: false, tab: "agents" },
        { key: "webhook", label: "Connect a ticket source", done: false, tab: "webhooks" },
      ],
    },
  });
  await mockApi(page, "**/api/admin/runtime/catalog", {
    runtimeFamily: "codex",
    skills: [{ slug: "using-superpowers", name: "using-superpowers" }],
    mcpServers: [
      { slug: "openaiDeveloperDocs", name: "OpenAI Developer Docs", source: "openai_preset", installState: "available" },
    ],
  });
  await mockApi(page, "**/api/admin/runtime/profiles", []);

  await page.goto("/admin/?tab=agents");

  await expect(page.getByText("Choose the default Codex runtime profile below before connecting Codex.")).toBeVisible();
  await expect(page.getByText("Everything here is saved to the managed Codex runtime for this tenant.")).toBeVisible();
  await expect(page.getByTestId("runtime-profile-form")).toBeVisible();
  await expect(page.getByLabel("using-superpowers")).toBeVisible();
  await expect(page.getByTestId("runtime-skills-section")).toBeVisible();
  await expect(page.getByTestId("runtime-mcp-section")).toBeVisible();
  await expect(page.getByTestId("runtime-mcp-registry-results")).toBeVisible();
  await expect(page.getByTestId("custom-runtime-skill-form")).toBeVisible();
  await expect(page.getByTestId("custom-runtime-mcp-form")).toBeVisible();
});

test("shows setup progress and lets Configure buttons switch onboarding tabs", async ({ page }) => {
  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "github",
        status: "not_configured",
        manifest: {
          id: "github",
          name: "GitHub",
          description: "Connect GitHub",
          category: "source",
        },
      },
      {
        id: "codex",
        status: "not_configured",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
      {
        id: "slack",
        status: "not_configured",
        manifest: {
          id: "slack",
          name: "Slack",
          description: "Slack tickets",
          category: "source",
        },
      },
    ],
    setupProgress: {
      completed: 1,
      total: 3,
      steps: [
        { key: "github", label: "Connect GitHub App", done: true, tab: "github" },
        { key: "agent", label: "Configure a coding agent", done: false, tab: "agents" },
        { key: "webhook", label: "Connect a ticket source", done: false, tab: "webhooks" },
      ],
    },
  });

  await page.goto("/admin/");

  await expect(page.getByText("Setup Progress")).toBeVisible();
  await expect(page.getByText("1/3 complete")).toBeVisible();

  await page
    .locator(".setup-progress-step")
    .filter({ hasText: "Configure a coding agent" })
    .getByRole("button", { name: "Configure" })
    .click();
  await expect(page.locator(".navbar-tab.active")).toHaveText("Agents");
  await expect(page.getByTestId("agent-card-codex")).toBeVisible();

  await page
    .locator(".setup-progress-step")
    .filter({ hasText: "Connect a ticket source" })
    .getByRole("button", { name: "Configure" })
    .click();
  await expect(page.locator(".navbar-tab.active")).toHaveText("Webhooks");
  await expect(page.getByText("Slack", { exact: true })).toBeVisible();
});

test("shows a clean GitHub onboarding screen when no tenant exists yet", async ({ page }) => {
  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "github",
        status: "not_configured",
        manifest: {
          id: "github",
          name: "GitHub",
          description: "Connect GitHub",
          category: "source",
        },
      },
    ],
    setupProgress: {
      completed: 0,
      total: 3,
      steps: [
        { key: "github", label: "Connect GitHub App", done: false, tab: "github" },
        { key: "agent", label: "Configure a coding agent", done: false, tab: "agents" },
        { key: "webhook", label: "Connect a ticket source", done: false, tab: "webhooks" },
      ],
    },
  });
  await mockApi(page, "**/api/admin/repos?*", {
    repos: [],
    filteredCount: 0,
    totalCount: 0,
    activeCount: 0,
    selectedCount: 0,
    profiledCount: 0,
  });
  await mockApi(page, "**/api/admin/repos/github-manage-url", { url: null });

  await page.goto("/admin/");

  await expect(page.getByText("Failed to load integrations")).toHaveCount(0);
  await expect(page.getByText("Failed to load repos")).toHaveCount(0);
  await expect(page.getByText("No repositories found.")).toBeVisible();
  await expect(page.getByText("Connect GitHub App")).toBeVisible();
});

test("opens the GitHub install step after an app_created redirect", async ({ page }) => {
  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "github",
        status: "configured",
        manifest: {
          id: "github",
          name: "GitHub",
          description: "Connect GitHub",
          category: "source",
        },
      },
    ],
    setupProgress: {
      completed: 1,
      total: 3,
      steps: [
        { key: "github", label: "Connect GitHub App", done: false, tab: "github" },
      ],
    },
  });
  await mockApi(page, "**/api/admin/integrations/github/installation-status*", {
    installed: false,
    tenantId: "tenant-1",
    appSlug: "ticket-to-pr",
  });

  await page.goto("/admin/?setup=github&status=app_created&tenant=tenant-1&appSlug=ticket-to-pr");

  await expect(page.getByText("Install the GitHub App")).toBeVisible();
  await expect.poll(() => new URL(page.url()).search).toBe("");

  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(page.getByText("GitHub Connected")).toBeVisible();
});

test("creates and updates runtime profiles from the agents tab", async ({ page }) => {
  const runtimeProfiles = [];
  let createdPayload = null;
  let updatedPayload = null;

  await mockAdminBootstrap(page, {
    featureFlags: {
      phase1RuntimeV2: true,
      codexOnlyOnboardingV1: true,
    },
    integrations: [
      {
        id: "codex",
        status: "connected",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
    ],
    activeCodingAgent: "codex",
  });
  await mockApi(page, "**/api/admin/runtime/catalog", {
    runtimeFamily: "codex",
    skills: [
      { slug: "using-superpowers", name: "using-superpowers" },
      { slug: "karpathy-guidelines", name: "karpathy-guidelines" },
    ],
    mcpServers: [],
  });
  await page.route("**/api/admin/runtime/profiles", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(runtimeProfiles),
      });
      return;
    }

    createdPayload = route.request().postDataJSON();
    const created = {
      id: "profile-1",
      tenantId: "default",
      profileKey: createdPayload.profileKey,
      description: createdPayload.description,
      isDefault: createdPayload.isDefault,
      content: {
        runtimeFamily: "codex",
        model: createdPayload.content.model,
        skillBundles: createdPayload.content.skillBundles,
        mcpServers: createdPayload.content.mcpServers,
      },
    };
    runtimeProfiles.splice(0, runtimeProfiles.length, created);
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify(created),
    });
  });
  await page.route("**/api/admin/runtime/profiles/profile-1", async (route) => {
    updatedPayload = route.request().postDataJSON();
    const updated = {
      ...runtimeProfiles[0],
      description: updatedPayload.description,
      isDefault: updatedPayload.isDefault,
      content: {
        runtimeFamily: "codex",
        model: updatedPayload.content.model,
        skillBundles: updatedPayload.content.skillBundles,
        mcpServers: updatedPayload.content.mcpServers,
      },
    };
    runtimeProfiles.splice(0, runtimeProfiles.length, updated);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(updated),
    });
  });

  await page.goto("/admin/?tab=agents");

  await page.getByPlaceholder("default").fill("incident-response");
  await page.getByPlaceholder("What this profile is for").fill("Initial incident response profile");
  await page.getByPlaceholder("gpt-5-codex").fill("gpt-5.4");
  await page.getByLabel("using-superpowers").click();
  await page.getByLabel("karpathy-guidelines").click();
  await page.getByRole("button", { name: "Save Profile" }).click();

  expect(createdPayload).toEqual({
    profileKey: "incident-response",
    description: "Initial incident response profile",
    isDefault: true,
    content: {
      model: "gpt-5.4",
      skillBundles: ["karpathy-guidelines", "using-superpowers"],
      mcpServers: [],
    },
  });
  await expect(page.getByText("incident-response")).toBeVisible();

  await page.getByPlaceholder("What this profile is for").fill("Updated incident response profile");
  await page.getByRole("button", { name: "Save Profile" }).click();

  expect(updatedPayload).toEqual({
    profileKey: "incident-response",
    description: "Updated incident response profile",
    isDefault: true,
    content: {
      model: "gpt-5.4",
      skillBundles: ["karpathy-guidelines", "using-superpowers"],
      mcpServers: [],
    },
  });
});

test("lets operators add an OpenAI skill and create a custom skill from the agents tab", async ({ page }) => {
  const runtimeCatalog = {
    runtimeFamily: "codex",
    skills: [
      {
        slug: "using-superpowers",
        name: "using-superpowers",
        description: "Official OpenAI skill",
        source: "openai_curated",
        installState: "available",
      },
    ],
    mcpServers: [],
  };
  const installPayloads = [];
  const createdSkillPayloads = [];

  await mockAdminBootstrap(page, {
    featureFlags: {
      phase1RuntimeV2: true,
      codexOnlyOnboardingV1: true,
    },
    integrations: [
      {
        id: "codex",
        status: "connected",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
    ],
    activeCodingAgent: "codex",
  });
  await page.route("**/api/admin/runtime/catalog", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(runtimeCatalog),
    });
  });
  await mockApi(page, "**/api/admin/runtime/profiles", []);
  await page.route("**/api/admin/runtime/bundles/install", async (route) => {
    const payload = route.request().postDataJSON();
    installPayloads.push(payload);

    if (payload.sourceType === "openai_curated") {
      runtimeCatalog.skills = [
        {
          slug: "using-superpowers",
          name: "using-superpowers",
          description: "Official OpenAI skill",
          source: "openai_curated",
          installState: "installed",
        },
      ];
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(runtimeCatalog.skills[0]),
      });
      return;
    }
  });
  await page.route("**/api/admin/runtime/skills/create", async (route) => {
    const payload = route.request().postDataJSON();
    createdSkillPayloads.push(payload);
    runtimeCatalog.skills = [
      {
        slug: "using-superpowers",
        name: "using-superpowers",
        description: "Official OpenAI skill",
        source: "openai_curated",
        installState: "installed",
      },
      {
        slug: payload.slug,
        name: payload.displayName || payload.slug,
        description: payload.description,
        source: "custom",
        installState: "installed",
      },
    ];
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify(runtimeCatalog.skills[1]),
    });
  });

  await page.goto("/admin/?tab=agents");

  await expect(page.getByTestId("runtime-skills-section")).toBeVisible();
  await page.getByRole("button", { name: "Add using-superpowers" }).click();
  await expect(page.getByLabel("using-superpowers")).toBeVisible();

  await page.getByPlaceholder("incident-triage").fill("custom-skill");
  await page.getByPlaceholder("When this skill should be used").fill("Use when triaging incidents");
  await page
    .getByPlaceholder("Describe the workflow, checks, and expected output for this skill.")
    .fill("Review recent changes and summarize the likely failure mode.");
  await page.getByRole("button", { name: "Save Skill" }).click();
  await expect(page.getByLabel("custom-skill")).toBeVisible();

  expect(installPayloads).toEqual([
    {
      kind: "skill",
      sourceType: "openai_curated",
      sourceRef: "using-superpowers",
    },
  ]);
  expect(createdSkillPayloads).toEqual([
    {
      slug: "custom-skill",
      description: "Use when triaging incidents",
      instructions: "Review recent changes and summarize the likely failure mode.",
    },
  ]);
});

test("lets operators add registry and custom MCP servers from the agents tab", async ({ page }) => {
  const runtimeCatalog = {
    runtimeFamily: "codex",
    skills: [],
    mcpServers: [],
  };
  const registrySearches = [];
  const installedPayloads = [];

  await mockAdminBootstrap(page, {
    featureFlags: {
      phase1RuntimeV2: true,
      codexOnlyOnboardingV1: true,
    },
    integrations: [
      {
        id: "codex",
        status: "connected",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
    ],
    activeCodingAgent: "codex",
  });
  await page.route("**/api/admin/runtime/catalog", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(runtimeCatalog),
    });
  });
  await mockApi(page, "**/api/admin/runtime/profiles", []);
  await page.route("**/api/admin/runtime/mcp/search?*", async (route) => {
    registrySearches.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          slug: "playwright-mcp",
          name: "Playwright MCP",
          description: "Browser automation for Codex",
          source: "mcp_registry",
          installState: "available",
          metadata: {
            definition: {
              slug: "playwright-mcp",
              displayName: "Playwright MCP",
              description: "Browser automation for Codex",
              transport: "stdio",
              config: {
                command: "npx",
                args: ["-y", "@playwright/mcp@1.0.0"],
              },
            },
          },
        },
      ]),
    });
  });
  await page.route("**/api/admin/runtime/mcp/install", async (route) => {
    const payload = route.request().postDataJSON();
    installedPayloads.push(payload);

    if (payload.definition?.slug === "internal-docs") {
      runtimeCatalog.mcpServers = [
        ...runtimeCatalog.mcpServers,
        {
          slug: "internal-docs",
          name: "Internal Docs",
          description: "Private docs server",
          source: "custom",
          installState: "installed",
        },
      ];
    } else {
      runtimeCatalog.mcpServers = [
        {
          slug: "playwright-mcp",
          name: "Playwright MCP",
          description: "Browser automation for Codex",
          source: "custom",
          installState: "installed",
        },
        ...runtimeCatalog.mcpServers,
      ];
    }

    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify(runtimeCatalog.mcpServers[0]),
    });
  });

  await page.goto("/admin/?tab=agents");

  await page.getByTestId("mcp-catalog-search").fill("playwright");
  await expect(page.getByRole("button", { name: "Add registry server playwright-mcp" })).toBeVisible();
  await page.getByRole("button", { name: "Add registry server playwright-mcp" }).click();
  await expect(page.getByLabel("Playwright MCP")).toBeVisible();

  await page.getByPlaceholder("internal-docs").fill("internal-docs");
  await page.getByPlaceholder("Internal Docs").fill("Internal Docs");
  await page.getByPlaceholder("What this server is for").fill("Private docs server");
  await page.getByPlaceholder("https://example.com/mcp").fill("https://docs.example.test/mcp");
  await page.getByRole("button", { name: "Save MCP Server" }).click();
  await expect(page.getByLabel("Internal Docs")).toBeVisible();

  expect(registrySearches).not.toHaveLength(0);
  expect(installedPayloads).toEqual([
    {
      sourceType: "custom",
      definition: {
        slug: "playwright-mcp",
        displayName: "Playwright MCP",
        description: "Browser automation for Codex",
        transport: "stdio",
        config: {
          command: "npx",
          args: ["-y", "@playwright/mcp@1.0.0"],
        },
      },
    },
    {
      sourceType: "custom",
      definition: {
        slug: "internal-docs",
        displayName: "Internal Docs",
        description: "Private docs server",
        transport: "http",
        config: {
          url: "https://docs.example.test/mcp",
        },
      },
    },
  ]);
});

test("persists Google Chat guided setup progress across modal reopen", async ({ page }) => {
  let gchatDraft = null;

  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "gchat",
        status: "not_configured",
        manifest: {
          id: "gchat",
          name: "Google Chat",
          description: "Google Chat tickets",
          category: "source",
        },
      },
    ],
  });
  await page.route("**/api/admin/integrations/gchat/draft?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ draft: gchatDraft }),
    });
  });
  await page.route("**/api/admin/integrations/gchat/draft", async (route) => {
    const payload = route.request().postDataJSON();
    gchatDraft = payload;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, draft: payload }),
    });
  });

  await page.goto("/admin/?tab=webhooks");

  await page.getByRole("button", { name: "Connect" }).click();
  await page.getByRole("button", { name: "Guided Setup (recommended)" }).click();
  await page.getByPlaceholder("my-gcp-project").fill("byteonbyte");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: /Save Progress/i }).click();
  await page.getByRole("button", { name: "×" }).click();

  await page.getByRole("button", { name: "Connect" }).click();

  await expect(page.getByText("Step 2: OAuth Consent Screen")).toBeVisible();
  await expect(page.getByText("byteonbyte")).toBeVisible();
});

test("opens the Google Chat popup without waiting for draft persistence", async ({ page }) => {
  let releaseDraftSave = () => {};
  const draftSaveBlocked = new Promise<void>((resolve) => {
    releaseDraftSave = resolve;
  });

  await page.addInitScript(() => {
    (window as any).__gchatRequestCodeCalls = 0;
    (window as any).google = {
      accounts: {
        oauth2: {
          initCodeClient() {
            return {
              requestCode() {
                (window as any).__gchatRequestCodeCalls += 1;
              },
            };
          },
        },
      },
    };
  });

  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "gchat",
        status: "not_configured",
        manifest: {
          id: "gchat",
          name: "Google Chat",
          description: "Google Chat tickets",
          category: "source",
        },
      },
    ],
  });

  await page.route("**/api/admin/integrations/gchat/draft?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        draft: {
          mode: "guided",
          step: 4,
          gcpProjectId: "byteonbyte",
          oauthClientId: "client-id",
          oauthClientSecret: "client-secret",
        },
      }),
    });
  });

  await page.route("**/api/admin/integrations/gchat/draft", async (route) => {
    await draftSaveBlocked;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, draft: route.request().postDataJSON() }),
    });
  });

  await page.goto("/admin/?tab=webhooks");
  await page.getByRole("button", { name: "Connect" }).click();
  await page.evaluate(() => {
    const root = document.querySelector('[x-data="gchatSetup"]') as any;
    const component = root?.__x?.$data ?? root?._x_dataStack?.[0];
    if (!component) {
      throw new Error("Google Chat setup component was not initialized");
    }
    component.mode = "guided";
    component.step = 4;
    component.gcpProjectId = "byteonbyte";
    component.oauthClientId = "client-id";
    component.oauthClientSecret = "client-secret";
  });
  await page.evaluate(() => {
    (window as any).__gchatRequestCodeCalls = 0;
    (window as any).google = {
      accounts: {
        oauth2: {
          initCodeClient() {
            return {
              requestCode() {
                (window as any).__gchatRequestCodeCalls += 1;
              },
            };
          },
        },
      },
    };
  });
  await page.getByRole("button", { name: "Connect with Google" }).click();

  await expect.poll(async () => page.evaluate(() => (window as any).__gchatRequestCodeCalls)).toBe(1);

  releaseDraftSave();
});

test("shows actionable guidance when the Google Chat popup is closed", async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).google = {
      accounts: {
        oauth2: {
          initCodeClient(options: any) {
            return {
              requestCode() {
                options.error_callback?.({ type: "popup_closed" });
              },
            };
          },
        },
      },
    };
  });

  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "gchat",
        status: "not_configured",
        manifest: {
          id: "gchat",
          name: "Google Chat",
          description: "Google Chat tickets",
          category: "source",
        },
      },
    ],
  });

  await page.route("**/api/admin/integrations/gchat/draft?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        draft: {
          mode: "guided",
          step: 4,
          gcpProjectId: "byteonbyte",
          oauthClientId: "client-id",
          oauthClientSecret: "client-secret",
        },
      }),
    });
  });

  await page.route("**/api/admin/integrations/gchat/draft", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, draft: route.request().postDataJSON() }),
    });
  });

  await page.goto("/admin/?tab=webhooks");
  await page.getByRole("button", { name: "Connect" }).click();
  await page.evaluate(() => {
    const root = document.querySelector('[x-data="gchatSetup"]') as any;
    const component = root?.__x?.$data ?? root?._x_dataStack?.[0];
    if (!component) {
      throw new Error("Google Chat setup component was not initialized");
    }
    component.mode = "guided";
    component.step = 4;
    component.gcpProjectId = "byteonbyte";
    component.oauthClientId = "client-id";
    component.oauthClientSecret = "client-secret";
  });
  await page.getByRole("button", { name: "Connect with Google" }).click();

  await expect(page.getByText(/Allow popups for this site/)).toBeVisible();
  await expect(page.getByText(/authorized JavaScript origin/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue in this tab" })).toBeVisible();
});

test("lets operators select repos for indexing from the GitHub tab", async ({ page }) => {
  let reposState = [
    {
      id: "repo-1",
      repoFullName: "acme/web",
      defaultBranch: "main",
      description: "Web app",
      isActive: true,
      isSelected: false,
      lastProfiledAt: null,
    },
    {
      id: "repo-2",
      repoFullName: "acme/docs",
      defaultBranch: "main",
      description: "Docs",
      isActive: true,
      isSelected: false,
      lastProfiledAt: null,
    },
  ];
  let selectionPayload = null;

  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "github",
        status: "connected",
        manifest: {
          id: "github",
          name: "GitHub",
          description: "Connect GitHub",
          category: "source",
        },
      },
    ],
  });
  await page.route("**/api/admin/repos?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        repos: reposState,
        filteredCount: reposState.length,
        totalCount: reposState.length,
        activeCount: reposState.filter((repo) => repo.isActive).length,
        selectedCount: reposState.filter((repo) => repo.isSelected).length,
        profiledCount: reposState.filter((repo) => repo.lastProfiledAt).length,
      }),
    });
  });
  await mockApi(page, "**/api/admin/repos/github-manage-url", {
    url: "https://github.com/apps/ticket-to-pr/installations/new",
  });
  await page.route("**/api/admin/repos/selection", async (route) => {
    selectionPayload = route.request().postDataJSON();
    reposState = reposState.map((repo) => (
      selectionPayload.repoIds.includes(repo.id)
        ? { ...repo, isSelected: selectionPayload.isSelected }
        : repo
    ));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        updatedCount: selectionPayload.repoIds.length,
        isSelected: selectionPayload.isSelected,
        profileQueued: true,
        repos: reposState.filter((repo) => selectionPayload.repoIds.includes(repo.id)),
      }),
    });
  });

  await page.goto("/admin/?tab=github");

  await expect(page.getByText("GitHub controls which repos the app can access.")).toBeVisible();
  await page
    .locator("tr")
    .filter({ hasText: "acme/web" })
    .locator('input[type="checkbox"]')
    .click();
  await page.getByRole("button", { name: "Enable + Index Selected" }).click();

  expect(selectionPayload).toEqual({
    repoIds: ["repo-1"],
    isSelected: true,
    profileSelected: true,
  });
  await expect(page.getByText("1 selected")).toBeVisible();
  await expect(
    page.locator("tr").filter({ hasText: "acme/web" }).getByText("Selected"),
  ).toBeVisible();
});

test("hides the runtime panel cleanly when phase1 runtime is disabled", async ({ page }) => {
  await mockAdminBootstrap(page, {
    integrations: [
      {
        id: "codex",
        status: "connected",
        manifest: {
          id: "codex",
          name: "Codex",
          description: "OpenAI Codex",
          category: "coding_agent",
        },
      },
      {
        id: "claude_code",
        status: "connected",
        manifest: {
          id: "claude_code",
          name: "Claude Code",
          description: "Anthropic Claude Code",
          category: "coding_agent",
        },
      },
    ],
    activeCodingAgent: "codex",
  });

  await page.goto("/admin/?tab=agents");

  await expect(page.getByTestId("runtime-profiles-panel")).toHaveCount(0);
  await expect(page.getByTestId("agent-card-codex")).toBeVisible();
  await expect(page.getByText("Claude Code", { exact: true })).toBeVisible();
});
