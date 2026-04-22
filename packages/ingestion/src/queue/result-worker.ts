import { Worker } from "bullmq";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Config } from "../config.js";
import type { OutputRegistry } from "../outputs/registry.js";
import type { OutputPayload, OutputType } from "../outputs/types.js";
import type { ThreadMessage } from "../sources/types.js";
import { mergeThreadMessages } from "../sources/shared/thread-snapshot.js";
import { tickets, agentRuns, agentSessions } from "../db/schema.js";
import { logger } from "../shared/logger.js";
import { buildAgentThreadMessageFromPayload } from "../shared/agent-thread-message.js";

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
        // Determine ticket status for DB update
        const ticketStatus = data.status === "needs_input" ? "awaiting_input" : data.status;

        // Update ticket in DB
        await db
          .update(tickets)
          .set({
            classification: data.classification,
            classificationConfidence: data.classificationConfidence?.toString(),
            status: ticketStatus,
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

        // Also handle filesChangedSummary from agent-push model
        const filesChangedSummary = data.filesChangedSummary as
          | Record<string, Array<{ path: string }>>
          | undefined;
        if (filesChangedSummary) {
          for (const [, files] of Object.entries(filesChangedSummary)) {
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
        const payloadStartedAt = data.startedAt
          ? new Date(data.startedAt)
          : (data.started_at ? new Date(data.started_at) : null);
        const payloadCompletedAt = data.completedAt ? new Date(data.completedAt) : new Date();
        let existingRunStartedAt: Date | null = null;

        if (data.runId) {
          try {
            const [existingRun] = await db
              .select({ startedAt: agentRuns.startedAt })
              .from(agentRuns)
              .where(eq(agentRuns.id, data.runId))
              .limit(1);
            existingRunStartedAt = existingRun?.startedAt ?? null;
          } catch (runLookupErr) {
            log.warn({ error: runLookupErr }, "Failed to load existing agent_run lifecycle");
          }
        }

        const effectiveDurationSeconds =
          data.status !== "needs_input" && existingRunStartedAt
            ? Math.max(0, (payloadCompletedAt.getTime() - existingRunStartedAt.getTime()) / 1000)
            : data.durationSeconds;

        const agentRunValues = {
          tenantId: data.tenantId,
          ticketId: data.ticketId,
          targetRepo: targetRepoStr,
          status: data.status,
          branchName: data.branchName,
          diff: combinedDiff,
          filesChanged: allFilePaths,
          tokenUsage: data.tokenUsage,
          costUsd: data.costUsd?.toString(),
          durationSeconds: effectiveDurationSeconds?.toString(),
          errorMessage: data.failureReason,
          prUrl: data.prUrl,
          prNumber: data.prNumbers ? Object.values(data.prNumbers as Record<string, number>)[0] : undefined,
          stagesCompleted: (data.stagesCompleted ?? data.stages_completed ?? []) as string[],
          failedStage: (data.failedStage ?? data.failed_stage ?? null) as string | undefined,
          ...(data.runId
            ? {}
            : { startedAt: payloadStartedAt }),
          ...(data.status !== "needs_input"
            ? {
                completedAt: payloadCompletedAt,
              }
            : {}),
        };

        // Phase-1 result payloads include a stable runId; update that row in place.
        // Keep the legacy insert fallback only for older payloads that do not have one.
        let agentRunId: string | undefined = data.runId;
        try {
          if (data.runId) {
            await db
              .update(agentRuns)
              .set(agentRunValues)
              .where(eq(agentRuns.id, data.runId));
          } else if (data.status !== "needs_input") {
            const [inserted] = await db
              .insert(agentRuns)
              .values(agentRunValues)
              .returning({ id: agentRuns.id });
            agentRunId = inserted?.id;
          }
        } catch (runErr) {
          log.warn({ error: runErr }, data.runId ? "Failed to update agent_run record, continuing" : "Failed to insert agent_run record, continuing");
        }

        // Determine the source from the ticket
        const [ticket] = await db
          .select({ source: tickets.source, thread: tickets.thread })
          .from(tickets)
          .where(eq(tickets.id, data.ticketId))
          .limit(1);

        // Build output payload
        const payload: OutputPayload = {
          type: data.status as OutputType,
          ticketId: data.ticketId,
          tenantId: data.tenantId,
          source: ticket?.source ?? "",
          classification: data.classification,
          configResolution: data.configResolution,
          targetRepos: data.targetRepos,
          branchName: data.branchName,
          failureReason: data.failureReason,
          replyMetadata: data.replyMetadata,
          isFollowUp: data.isFollowUp,
          followUpPrUrl: data.previousPrUrl,
          followUpPrNumber: data.previousPrNumber,
        };

        // Agent-push model: agent already created the PR
        if (data.agentCreatedPr) {
          payload.agentCreatedPr = true;
          payload.prUrl = data.prUrl;
          payload.prUrls = data.prUrls;
          payload.prNumbers = data.prNumbers;
          // Pass filesChangedSummary so notifiers can report file counts
          if (data.filesChangedSummary) {
            payload.filesChangedSummary = data.filesChangedSummary as Record<string, Array<{ path: string; status: string }>>;
          }
        } else {
          // Legacy diff-return model
          payload.diffs = data.diffs;
          payload.filesChanged = data.filesChanged;
          payload.prTitle = data.prTitle;
          payload.prBody = data.prBody;
        }

        // Non-PR response (resolved/answered)
        if (data.response) {
          payload.agentResponse = data.response;
          // For resolved with response, use it as configResolution too
          if (!payload.configResolution) {
            payload.configResolution = data.response;
          }
        }

        // Needs-input (agent asking user a question)
        if (data.status === "needs_input") {
          payload.agentQuestion = data.question;
          payload.sessionId = data.sessionId;

          // Persist resume-relevant data on the session so webhooks can
          // reconstruct the full agent.resume payload when the user replies
          if (data.sessionId) {
            try {
              const [existingSession] = await db
                .select({ result: agentSessions.result })
                .from(agentSessions)
                .where(eq(agentSessions.id, data.sessionId))
                .limit(1);
              const existingResult =
                existingSession?.result &&
                typeof existingSession.result === "object" &&
                !Array.isArray(existingSession.result)
                  ? existingSession.result
                  : {};
              const sessionResult = {
                ...existingResult,
                ...(data.runId
                  ? {
                      phase1Runtime: true,
                      runId: data.runId,
                    }
                  : {}),
                ...(data.runtimeProfileId
                  ? { runtimeProfileId: data.runtimeProfileId }
                  : {}),
                ...(data.runtimeSpecId
                  ? { runtimeSpecId: data.runtimeSpecId }
                  : {}),
                ...(data.artifactKeys
                  ? { artifactKeys: data.artifactKeys }
                  : {}),
                ...(data.eventStats
                  ? { eventStats: data.eventStats }
                  : {}),
                targetRepos: data.targetRepos ?? [],
                branchName: data.branchName ?? "",
              };
              await db
                .update(agentSessions)
                .set({
                  result: sessionResult,
                })
                .where(eq(agentSessions.id, data.sessionId));
            } catch (sessionErr) {
              log.warn({ error: sessionErr }, "Failed to persist resume data on session");
            }
          }
        }

        const dispatchResult = await outputRegistry.dispatch(payload);

        if (dispatchResult.successfulChannels.length > 0 && ticket) {
          const agentThreadMessage = buildAgentThreadMessageFromPayload(payload, {
            author: data.agentBackend ?? "Agent",
            deliveredAt: payloadCompletedAt.toISOString(),
          });

          if (agentThreadMessage) {
            try {
              await db
                .update(tickets)
                .set({
                  thread: mergeThreadMessages(ticket.thread as ThreadMessage[] | null | undefined, [agentThreadMessage]),
                  updatedAt: new Date(),
                })
                .where(eq(tickets.id, data.ticketId));
            } catch (threadErr) {
              log.warn({ error: threadErr }, "Failed to persist outbound agent reply into ticket thread snapshot");
            }
          }
        }

        if (data.sessionId) {
          try {
            const [existingSession] = await db
              .select({ result: agentSessions.result })
              .from(agentSessions)
              .where(eq(agentSessions.id, data.sessionId))
              .limit(1);
            const existingResult =
              existingSession?.result &&
              typeof existingSession.result === "object" &&
              !Array.isArray(existingSession.result)
                ? existingSession.result
                : {};
            await db
              .update(agentSessions)
              .set({
                result: {
                  ...existingResult,
                  deliveryAttemptedChannels: dispatchResult.attemptedChannels,
                  deliverySuccessfulChannels: dispatchResult.successfulChannels,
                  deliveryFailures: dispatchResult.failures,
                },
              })
              .where(eq(agentSessions.id, data.sessionId));
          } catch (sessionErr) {
            log.warn({ error: sessionErr }, "Failed to persist output delivery status on session");
          }
        }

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
