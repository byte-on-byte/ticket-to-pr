import { Worker } from "bullmq";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { OutputRegistry } from "../outputs/registry.js";
import type { OutputPayload, OutputType } from "../outputs/types.js";
import { tickets, agentRuns } from "../db/schema.js";
import { logger } from "../shared/logger.js";

export function createResultWorker(
  config: Config,
  db: NodePgDatabase<any>,
  outputRegistry: OutputRegistry,
): Worker {
  const worker = new Worker(
    "agent.result",
    async (job) => {
      const data = job.data;
      const log = logger.child({ jobId: job.id, ticketId: data.ticketId });

      log.info({ status: data.status }, "Processing agent result");

      try {
        // Update ticket in DB
        await db
          .update(tickets)
          .set({
            classification: data.classification,
            classificationConfidence: data.classificationConfidence?.toString(),
            status: data.status,
            updatedAt: new Date(),
          })
          .where(eq(tickets.id, data.ticketId));

        // Flatten files_changed from all repos for the text[] column
        const allFilePaths: string[] = [];
        const filesChanged = data.filesChanged as
          | Record<string, Array<{ path: string }>>
          | undefined;
        if (filesChanged) {
          for (const [, files] of Object.entries(filesChanged)) {
            for (const f of files) {
              allFilePaths.push(f.path);
            }
          }
        }

        // Combine diffs from all repos
        const combinedDiff = data.diffs
          ? Object.entries(data.diffs as Record<string, string>)
              .map(([repo, diff]) => `# ${repo}\n${diff}`)
              .join("\n\n")
          : undefined;

        // Store target repos as comma-separated string
        const targetRepoStr = (data.targetRepos as string[] | undefined)?.join(",");

        // Create agent run record
        let agentRunId: string | undefined;
        try {
          const [inserted] = await db.insert(agentRuns).values({
            tenantId: data.tenantId,
            ticketId: data.ticketId,
            targetRepo: targetRepoStr,
            status: data.status,
            branchName: data.branchName,
            diff: combinedDiff,
            filesChanged: allFilePaths,
            tokenUsage: data.tokenUsage,
            costUsd: data.costUsd?.toString(),
            completedAt: new Date(data.completedAt),
            durationSeconds: data.durationSeconds?.toString(),
            errorMessage: data.failureReason,
          }).returning({ id: agentRuns.id });
          agentRunId = inserted?.id;
        } catch (insertErr) {
          log.warn({ error: insertErr }, "Failed to insert agent_run record, continuing");
        }

        // Determine the source from the ticket
        const [ticket] = await db
          .select({ source: tickets.source })
          .from(tickets)
          .where(eq(tickets.id, data.ticketId))
          .limit(1);

        // Dispatch to output channels
        const payload: OutputPayload = {
          type: data.status as OutputType,
          ticketId: data.ticketId,
          tenantId: data.tenantId,
          source: ticket?.source ?? "",
          classification: data.classification,
          configResolution: data.configResolution,
          diffs: data.diffs,
          filesChanged: data.filesChanged,
          targetRepos: data.targetRepos,
          branchName: data.branchName,
          prTitle: data.prTitle,
          prBody: data.prBody,
          failureReason: data.failureReason,
          replyMetadata: data.replyMetadata,
          isFollowUp: data.isFollowUp,
          followUpPrUrl: data.previousPrUrl,
          followUpPrNumber: data.previousPrNumber,
        };

        await outputRegistry.dispatch(payload);

        // Update agent_run with PR details from output dispatch
        if (agentRunId && (payload.prUrl || payload.prNumber)) {
          try {
            await db
              .update(agentRuns)
              .set({
                prUrl: payload.prUrl,
                prNumber: payload.prNumber,
              })
              .where(eq(agentRuns.id, agentRunId));
          } catch (updateErr) {
            log.warn({ error: updateErr }, "Failed to update agent_run with PR details");
          }
        }

        log.info("Agent result processed successfully");
      } catch (err) {
        log.error({ error: err }, "Failed to process agent result");
        throw err;
      }
    },
    {
      connection: {
        host: config.REDIS_HOST,
        port: config.REDIS_PORT,
      },
      concurrency: 5,
    },
  );

  worker.on("error", (err) => {
    logger.error({ error: err }, "Result worker error");
  });

  return worker;
}
