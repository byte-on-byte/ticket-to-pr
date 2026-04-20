import { expect, test } from "@playwright/test";

import { mockApi } from "../support/mocks.js";

test("shows codex runtime profiles on the agents tab", async ({ page }) => {
  await mockApi(page, "**/api/admin/config", {
    serviceBaseUrl: "http://127.0.0.1:4173",
    enablePhase1RuntimeV2: true,
    enableCodexOnlyOnboardingV1: true,
  });
  await mockApi(page, "**/api/admin/integrations", [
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
  ]);
  await mockApi(page, "**/api/admin/coding-agent", {
    activeCodingAgent: "codex",
  });
  await mockApi(page, "**/api/admin/setup-progress", {
    completed: 4,
    total: 4,
    steps: [],
  });
  await mockApi(page, "**/api/admin/runtime/catalog", {
    runtimeFamily: "codex",
    skills: [{ slug: "using-superpowers", name: "using-superpowers" }],
    plugins: [{ slug: "github", name: "github" }],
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
        pluginBundles: ["github"],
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
