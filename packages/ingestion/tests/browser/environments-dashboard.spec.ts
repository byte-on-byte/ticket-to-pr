import { expect, test } from "@playwright/test";

import { mockApi } from "../support/mocks.js";

async function mockAdminBootstrap(page) {
  await mockApi(page, "**/api/admin/config", {
    serviceBaseUrl: "http://127.0.0.1:4173",
    featureFlags: {
      phase1RuntimeV2: false,
      codexOnlyOnboardingV1: false,
    },
  });
  await mockApi(page, "**/api/admin/integrations", []);
  await mockApi(page, "**/api/admin/coding-agent", {
    activeCodingAgent: null,
  });
  await mockApi(page, "**/api/admin/setup-progress", {
    completed: 3,
    total: 3,
    steps: [],
  });
}

test("creates, tests, edits, and deletes an SSH environment from the admin UI", async ({ page }) => {
  const environments = [
    {
      id: "env-local",
      backend: "local",
      name: "Local Dev",
      config: {},
      capabilities: [],
      isDefault: true,
    },
  ];
  let createdPayload = null;
  let updatedPayload = null;

  await mockAdminBootstrap(page);
  await page.route("**/api/admin/environments", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(environments),
      });
      return;
    }

    createdPayload = route.request().postDataJSON();
    const created = {
      id: "env-ssh",
      backend: createdPayload.backend,
      name: createdPayload.name,
      config: createdPayload.config,
      capabilities: [],
      isDefault: createdPayload.isDefault,
    };
    environments.push(created);
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify(created),
    });
  });
  await page.route("**/api/admin/environments/env-ssh/test", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, message: "SSH connection successful" }),
    });
  });
  await page.route("**/api/admin/environments/env-ssh", async (route) => {
    if (route.request().method() === "PUT") {
      updatedPayload = route.request().postDataJSON();
      const updated = {
        ...environments.find((environment) => environment.id === "env-ssh"),
        name: updatedPayload.name,
        config: updatedPayload.config,
        isDefault: updatedPayload.isDefault,
      };
      const index = environments.findIndex((environment) => environment.id === "env-ssh");
      environments.splice(index, 1, updated);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(updated),
      });
      return;
    }

    const index = environments.findIndex((environment) => environment.id === "env-ssh");
    environments.splice(index, 1);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true }),
    });
  });

  await page.goto("/admin/?tab=environments");

  await expect(page.getByText("Local Dev")).toBeVisible();

  await page.locator("select").first().selectOption("ssh");
  await page.getByPlaceholder("My Environment").fill("SSH Staging");
  await page.getByPlaceholder("192.168.1.100").fill("10.0.0.15");
  await page.getByPlaceholder("22").fill("2222");
  await page.getByPlaceholder("ubuntu").fill("deploy");
  await page.getByRole("button", { name: "Add Environment" }).click();

  expect(createdPayload).toEqual({
    backend: "ssh",
    name: "SSH Staging",
    isDefault: false,
    config: {
      host: "10.0.0.15",
      port: 2222,
      username: "deploy",
    },
  });
  await expect(page.getByText("SSH Staging")).toBeVisible();

  const sshCard = page.locator(".integration-card").filter({ hasText: "SSH Staging" }).first();
  await sshCard.getByRole("button", { name: "Test" }).click();
  await expect(sshCard.getByText("SSH connection successful")).toBeVisible();

  await sshCard.getByRole("button", { name: "Edit" }).click();
  await sshCard.locator("input").nth(0).fill("SSH Production");
  await sshCard.locator("input").nth(1).fill("10.0.0.20");
  await sshCard.getByRole("button", { name: "Save" }).click();

  expect(updatedPayload).toEqual({
    name: "SSH Production",
    config: {
      host: "10.0.0.20",
      port: 2222,
      username: "deploy",
    },
    isDefault: false,
  });
  await expect(page.getByText("SSH Production")).toBeVisible();

  page.once("dialog", (dialog) => dialog.accept());
  await page
    .locator(".integration-card")
    .filter({ hasText: "SSH Production" })
    .first()
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(page.getByText("SSH Production")).toHaveCount(0);
});
