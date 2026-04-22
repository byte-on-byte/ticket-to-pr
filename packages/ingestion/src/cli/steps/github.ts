import { input, select, confirm } from "@inquirer/prompts";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { IntegrationRegistry } from "../../integrations/registry.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { GitHubProvider } from "../../integrations/github/provider.js";
import { runGitHubFlow } from "../flows/github.js";
import { heading, success, error, info, spinner, warn } from "../ui.js";
import { tenants, repoProfiles } from "../../db/schema.js";
import type { OnboardingState } from "../onboarding-state.js";

export async function runGitHubStep(
  state: OnboardingState,
  db: NodePgDatabase<any>,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
): Promise<void> {
  heading("Step 4 · GitHub");

  // Ask for GitHub org name → becomes tenantId
  const orgName = await input({
    message: "GitHub organization or username:",
    validate: (val) => (val.trim().length > 0 ? true : "Required"),
  });

  const tenantId = orgName.trim();
  state.metadata.githubOrg = tenantId;
  state.metadata.tenantId = tenantId;

  // Ensure tenant row exists
  await ensureTenant(db, tenantId, orgName.trim());

  const baseUrl = state.metadata.baseUrl || `http://localhost:${process.env.PORT || "3000"}`;

  // Run existing GitHub flow
  const provider = registry.get("github") as GitHubProvider | undefined;
  if (!provider) {
    error("GitHub provider not found");
    return;
  }

  const result = await runGitHubFlow(provider, credentialResolver, tenantId, baseUrl, { orgName: tenantId });
  if (!result.configured) {
    warn("GitHub was not configured. You can set it up later.");
    return;
  }

  state.metadata.githubAppId = result.appId;
  state.metadata.githubAppSlug = result.appSlug;

  // Guide installation + detect repos
  await guideInstallation(state, db, credentialResolver, tenantId);
}

async function ensureTenant(
  db: NodePgDatabase<any>,
  tenantId: string,
  githubOrg: string,
): Promise<void> {
  const [existing] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.tenantId, tenantId))
    .limit(1);

  if (!existing) {
    await db.insert(tenants).values({
      tenantId,
      githubOrg,
      status: "active",
    });
    info(`Tenant "${tenantId}" created`);
  }
}

async function guideInstallation(
  state: OnboardingState,
  db: NodePgDatabase<any>,
  credentialResolver: CredentialResolver,
  tenantId: string,
): Promise<void> {
  // Load GitHub credentials to authenticate as the app
  let creds: Record<string, string>;
  try {
    creds = await credentialResolver.resolve("github", tenantId);
  } catch {
    warn("Could not load GitHub credentials for installation detection");
    return;
  }

  const appSlug = creds.appSlug || state.metadata.githubAppSlug;
  if (!appSlug) {
    info("Could not determine app slug. Please install the app manually.");
    return;
  }

  // Check if already installed
  const existingInstallation = await findInstallation(creds);
  if (existingInstallation) {
    success(`GitHub App already installed (installation ID: ${existingInstallation.id})`);
    await saveInstallation(db, tenantId, existingInstallation.id);
    await populateRepos(db, creds, tenantId, existingInstallation.id);
    return;
  }

  // Guide user to install
  const installUrl = `https://github.com/apps/${appSlug}/installations/new`;
  console.log();
  info("Install the GitHub App on your organization:");
  console.log(`    ${installUrl}`);
  console.log();

  try {
    const open = (await import("open")).default;
    await open(installUrl);
  } catch {
    // Browser may not be available
  }

  // Poll for installation
  const spin = spinner("Waiting for installation...");
  const installation = await pollForInstallation(creds, 60);
  if (installation) {
    spin.succeed(`App installed (installation ID: ${installation.id})`);
    await saveInstallation(db, tenantId, installation.id);
    await populateRepos(db, creds, tenantId, installation.id);
  } else {
    spin.fail("Installation not detected. You can install later.");
    info(`Install URL: ${installUrl}`);
  }
}

async function findInstallation(
  creds: Record<string, string>,
): Promise<{ id: number } | null> {
  try {
    const { createAppAuth } = await import("@octokit/auth-app");
    const { Octokit } = await import("@octokit/rest");

    const auth = createAppAuth({
      appId: creds.appId,
      privateKey: creds.privateKey,
    });

    const { token } = await auth({ type: "app" });
    const octokit = new Octokit({ auth: token });

    const { data } = await octokit.apps.listInstallations({ per_page: 1 });
    if (data.length > 0) {
      return { id: data[0].id };
    }
    return null;
  } catch {
    return null;
  }
}

async function pollForInstallation(
  creds: Record<string, string>,
  maxSeconds: number,
): Promise<{ id: number } | null> {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < maxSeconds) {
    const installation = await findInstallation(creds);
    if (installation) return installation;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return null;
}

async function saveInstallation(
  db: NodePgDatabase<any>,
  tenantId: string,
  installationId: number,
): Promise<void> {
  await db
    .update(tenants)
    .set({ githubInstallationId: installationId, updatedAt: new Date() })
    .where(eq(tenants.tenantId, tenantId));
}

async function populateRepos(
  db: NodePgDatabase<any>,
  creds: Record<string, string>,
  tenantId: string,
  installationId: number,
): Promise<void> {
  const spin = spinner("Fetching repositories...");
  try {
    const { createAppAuth } = await import("@octokit/auth-app");
    const { Octokit } = await import("@octokit/rest");

    const auth = createAppAuth({
      appId: creds.appId,
      privateKey: creds.privateKey,
      installationId,
    });

    const { token } = await auth({ type: "installation" });
    const octokit = new Octokit({ auth: token });

    const { data } = await octokit.apps.listReposAccessibleToInstallation({
      per_page: 100,
    });

    const repos = data.repositories ?? [];
    let added = 0;

    for (const repo of repos) {
      // Upsert repo profile
      const [existing] = await db
        .select({ id: repoProfiles.id })
        .from(repoProfiles)
        .where(eq(repoProfiles.repoFullName, repo.full_name))
        .limit(1);

      if (!existing) {
        await db.insert(repoProfiles).values({
          tenantId,
          repoFullName: repo.full_name,
          defaultBranch: repo.default_branch || "main",
          description: repo.description || "",
          isActive: true,
          isSelected: true,
        });
        added++;
      }
    }

    spin.succeed(`Found ${repos.length} repos (${added} new)`);

    // Display the repos
    if (repos.length > 0) {
      console.log();
      for (const repo of repos.slice(0, 10)) {
        info(`  ${repo.full_name}`);
      }
      if (repos.length > 10) {
        info(`  ... and ${repos.length - 10} more`);
      }
      console.log();
    }
  } catch (err) {
    spin.fail("Could not fetch repositories");
    info("Repos will be populated when the orchestrator runs");
  }
}
