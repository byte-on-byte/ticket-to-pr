import { createHash } from "node:crypto";

import { Queue } from "bullmq";
import { logger } from "../shared/logger.js";

let repoSyncQueue: Queue | null = null;

export interface RepoSyncJob {
  tenantId: string;
  trigger: string;
  repos?: Array<{ fullName: string; defaultBranch?: string; action?: string }>;
  enqueuedAt: string;
}

export function getRepoSyncQueue(redisHost: string, redisPort: number): Queue {
  if (!repoSyncQueue) {
    repoSyncQueue = new Queue("repo.sync", {
      connection: { host: redisHost, port: redisPort },
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 10000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    });
  }
  return repoSyncQueue;
}

export async function enqueueRepoSync(
  queue: Queue,
  job: RepoSyncJob,
): Promise<string> {
  // Dedup key: full sync by tenant, or per-repo for targeted events
  const jobId =
    job.repos?.length === 1
      ? buildRepoSyncJobId(job.tenantId, job.repos[0].fullName)
      : buildRepoSyncJobId(job.tenantId);

  const added = await queue.add("sync", job, { jobId });

  logger.info(
    { tenantId: job.tenantId, trigger: job.trigger, jobId: added.id },
    "Repo sync job enqueued",
  );

  return added.id!;
}

export function buildRepoSyncJobId(tenantId: string, repoFullName?: string): string {
  const parts = repoFullName
    ? [tenantId, repoFullName]
    : [tenantId];
  const rawKey = parts.join("|");
  const digest = createHash("sha256").update(rawKey).digest("hex").slice(0, 12);
  const label = parts
    .map((value) => value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .join("-");

  return label
    ? `repo-sync-${label}-${digest}`
    : `repo-sync-${digest}`;
}

export async function closeRepoSyncQueue() {
  if (repoSyncQueue) {
    await repoSyncQueue.close();
    repoSyncQueue = null;
  }
}
