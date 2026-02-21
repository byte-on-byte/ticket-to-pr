import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import * as schema from "../db/schema.js";
import { logger, type Logger } from "../shared/logger.js";
import { WebhookVerificationError } from "../shared/errors.js";
import type { TenantResolver } from "../services/tenant-resolver.js";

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

export function registerGitHubAppWebhook(
  app: FastifyInstance,
  config: Config,
  db: NodePgDatabase<typeof schema>,
  tenantResolver: TenantResolver,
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

    if (!verifyWebhookSignature(config.GITHUB_APP_WEBHOOK_SECRET!, signature, rawBody)) {
      throw new WebhookVerificationError("Invalid webhook signature");
    }

    const event = request.headers["x-github-event"] as string;
    const payload = typeof request.body === "string" ? JSON.parse(request.body) : request.body;
    const action = payload.action as string;

    log.info({ event, action }, "GitHub App webhook received");

    if (event === "installation") {
      await handleInstallation(db, payload, action, log, tenantResolver);
    } else if (event === "installation_repositories") {
      await handleInstallationRepositories(db, payload, action, log);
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
        .where(eq(schema.repoProfiles.repoFullName, repo.full_name));
    }
    log.info({ tenantId: orgLogin, count: removed.length }, "Repos deactivated");
  }
}
