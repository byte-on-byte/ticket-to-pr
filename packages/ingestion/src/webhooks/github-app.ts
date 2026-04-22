import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import { eq, and } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { CredentialResolver } from "../services/credential-resolver.js";
import * as schema from "../db/schema.js";
import { logger, type Logger } from "../shared/logger.js";
import { WebhookVerificationError } from "../shared/errors.js";
import type { TenantResolver } from "../services/tenant-resolver.js";
import { findTenantIdByGitHubInstallationId } from "../services/tenant-context.js";
import { enqueueRepoSync } from "../queue/repo-sync-producer.js";

function verifyWebhookSignature(
  secret: string,
  signature: string,
  body: string,
): boolean {
  const expected = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * Resolves the webhook secret for a given GitHub App webhook.
 * Tries DB-stored credentials first (per-tenant), then falls back to env var.
 */
export async function resolveGitHubWebhookSecret(
  payload: any,
  config: Config,
  credentialResolver: CredentialResolver,
  db: NodePgDatabase<typeof schema>,
): Promise<string | null> {
  // Try to determine the tenant from the payload (installation account login)
  const orgLogin = payload?.installation?.account?.login as string | undefined;

  if (orgLogin) {
    try {
      const creds = await credentialResolver.resolve("github", orgLogin);
      if (creds.webhookSecret) return creds.webhookSecret;
    } catch {
      // Fall through to env var
    }
  }

  // Also try the "sender" login in case tenant is the user, not the org
  const senderLogin = payload?.sender?.login as string | undefined;
  if (senderLogin && senderLogin !== orgLogin) {
    try {
      const creds = await credentialResolver.resolve("github", senderLogin);
      if (creds.webhookSecret) return creds.webhookSecret;
    } catch {
      // Fall through
    }
  }

  const installationId = payload?.installation?.id as number | undefined;
  const installationTenantId = await findTenantIdByGitHubInstallationId(db, installationId);
  if (installationTenantId) {
    try {
      const creds = await credentialResolver.resolve("github", installationTenantId);
      if (creds.webhookSecret) return creds.webhookSecret;
    } catch {
      // Fall through
    }
  }

  const singleTenantId = await findSingleConfiguredGitHubTenantId(db);
  if (singleTenantId) {
    try {
      const creds = await credentialResolver.resolve("github", singleTenantId);
      if (creds.webhookSecret) return creds.webhookSecret;
    } catch {
      // Fall through
    }
  }

  // Fall back to env var (legacy/global config)
  return config.GITHUB_APP_WEBHOOK_SECRET ?? null;
}

async function findSingleConfiguredGitHubTenantId(
  db: NodePgDatabase<typeof schema>,
): Promise<string | null> {
  if (!("select" in db) || typeof db.select !== "function") {
    return null;
  }

  let rows: Array<{ tenantId: string }> = [];
  try {
    rows = await db
      .select({ tenantId: schema.integrationConfigs.tenantId })
      .from(schema.integrationConfigs)
      .where(eq(schema.integrationConfigs.integrationId, "github"))
      .limit(2);
  } catch {
    return null;
  }

  if (rows.length !== 1) {
    return null;
  }

  return rows[0]?.tenantId ?? null;
}

export function registerGitHubAppWebhook(
  app: FastifyInstance,
  config: Config,
  db: NodePgDatabase<typeof schema>,
  tenantResolver: TenantResolver,
  credentialResolver: CredentialResolver,
  repoSyncQueue: Queue,
): void {
  app.post("/webhooks/github/app", async (request, reply) => {
    const log = logger.child({ webhook: "github-app" });

    // Verify signature
    const signature = request.headers["x-hub-signature-256"] as string | undefined;
    if (!signature) {
      throw new WebhookVerificationError("Missing X-Hub-Signature-256 header");
    }

    const rawBody =
      (request as any).rawBody ??
      (typeof request.body === "string"
        ? request.body
        : JSON.stringify(request.body));

    // Parse payload first to determine which tenant's secret to use
    const payload = typeof request.body === "string" ? JSON.parse(request.body) : request.body;

    const secret = await resolveGitHubWebhookSecret(payload, config, credentialResolver, db);
    if (!secret) {
      log.warn("No webhook secret found — cannot verify signature");
      throw new WebhookVerificationError("No webhook secret configured");
    }

    if (!verifyWebhookSignature(secret, signature, rawBody)) {
      throw new WebhookVerificationError("Invalid webhook signature");
    }

    const event = request.headers["x-github-event"] as string;
    const action = payload.action as string;

    log.info({ event, action }, "GitHub App webhook received");

    if (event === "installation") {
      await handleInstallation(db, payload, action, log, tenantResolver);

      // Trigger full repo sync for new installations
      if (action === "created") {
        const orgLogin = payload.installation?.account?.login as string;
        const repos = payload.repositories as Array<{ full_name: string; default_branch?: string }> | undefined;
        await enqueueRepoSync(repoSyncQueue, {
          tenantId: orgLogin,
          trigger: "installation.created",
          repos: repos?.map((r) => ({ fullName: r.full_name, defaultBranch: r.default_branch })),
          enqueuedAt: new Date().toISOString(),
        });
      }
    } else if (event === "installation_repositories") {
      await handleInstallationRepositories(db, payload, action, log);

      const added = payload.repositories_added as Array<{ full_name: string; default_branch?: string }> | undefined;
      const removed = payload.repositories_removed as Array<{ full_name: string }> | undefined;
      const orgLogin = payload.installation?.account?.login as string;

      if (added?.length) {
        // Trigger targeted profiling for newly added repos
        await enqueueRepoSync(repoSyncQueue, {
          tenantId: orgLogin,
          trigger: "installation_repositories",
          repos: added.map((r) => ({ fullName: r.full_name, defaultBranch: r.default_branch, action: "added" })),
          enqueuedAt: new Date().toISOString(),
        });
      }

      if (removed?.length && !added?.length) {
        // When repos are only removed (e.g. switching from "All" to "Selected"),
        // trigger a full sync so the orchestrator reconciles against the GitHub API.
        // This is a safety net in case the webhook payload is incomplete.
        await enqueueRepoSync(repoSyncQueue, {
          tenantId: orgLogin,
          trigger: "installation_repositories",
          enqueuedAt: new Date().toISOString(),
        });
      }
    }

    return reply.status(200).send({ received: true });
  });
}

async function handleInstallation(
  db: NodePgDatabase<typeof schema>,
  payload: any,
  action: string,
  log: Logger,
  tenantResolver: TenantResolver,
): Promise<void> {
  const installation = payload.installation;
  const installationId = installation.id as number;
  const orgLogin = installation.account.login as string;

  if (action === "created") {
    // Resolve tenant via TenantResolver (creates tenant + source connection)
    const resolved = await tenantResolver.resolve("github", orgLogin, {
      githubInstallationId: installationId,
      githubOrg: orgLogin,
    });

    // Explicitly update the installation ID on the tenant row.
    // TenantResolver skips upsertTenant() when the tenant already exists
    // (e.g. created by the manifest callback), so we must update it here.
    await db
      .update(schema.tenants)
      .set({
        githubInstallationId: installationId,
        status: "active",
        updatedAt: new Date(),
      })
      .where(eq(schema.tenants.tenantId, resolved.tenantId));

    log.info(
      { tenantId: resolved.tenantId, installationId, resolvedVia: resolved.source },
      "Tenant created/updated from GitHub App installation",
    );

    // Insert initial repos if included in the payload
    const repos = payload.repositories as Array<{ full_name: string; default_branch?: string }> | undefined;
    if (repos?.length) {
      for (const repo of repos) {
        await db
          .insert(schema.repoProfiles)
          .values({
            tenantId: resolved.tenantId,
            repoFullName: repo.full_name,
            defaultBranch: repo.default_branch ?? "main",
            isActive: true,
            isSelected: false,
            lastSyncedAt: new Date(),
          })
          .onConflictDoNothing();
      }
      log.info({ count: repos.length }, "Initial repos added");
    }
  } else if (action === "deleted" || action === "suspend") {
    // Suspend tenant and deactivate all repos
    await db
      .update(schema.tenants)
      .set({ status: "suspended", updatedAt: new Date() })
      .where(eq(schema.tenants.tenantId, orgLogin));

    await db
      .update(schema.repoProfiles)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(schema.repoProfiles.tenantId, orgLogin));

    log.info({ tenantId: orgLogin }, "Tenant suspended, repos deactivated");
  }
}

async function handleInstallationRepositories(
  db: NodePgDatabase<typeof schema>,
  payload: any,
  action: string,
  log: Logger,
): Promise<void> {
  const installation = payload.installation;
  const orgLogin = installation.account.login as string;

  const added = payload.repositories_added as Array<{ full_name: string; default_branch?: string }> | undefined;
  const removed = payload.repositories_removed as Array<{ full_name: string }> | undefined;

  if (added?.length) {
    for (const repo of added) {
      await db
        .insert(schema.repoProfiles)
        .values({
          tenantId: orgLogin,
          repoFullName: repo.full_name,
          defaultBranch: repo.default_branch ?? "main",
          isActive: true,
          isSelected: false,
          lastSyncedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [schema.repoProfiles.tenantId, schema.repoProfiles.repoFullName],
          set: {
            isActive: true,
            defaultBranch: repo.default_branch ?? "main",
            lastSyncedAt: new Date(),
            updatedAt: new Date(),
          },
        });
    }
    log.info({ tenantId: orgLogin, count: added.length }, "Repos added");
  }

  if (removed?.length) {
    for (const repo of removed) {
      await db
        .update(schema.repoProfiles)
        .set({ isActive: false, updatedAt: new Date() })
        .where(
          and(
            eq(schema.repoProfiles.tenantId, orgLogin),
            eq(schema.repoProfiles.repoFullName, repo.full_name),
          ),
        );
    }
    log.info({ tenantId: orgLogin, count: removed.length }, "Repos deactivated");
  }
}
