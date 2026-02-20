import { and, eq, inArray, isNotNull, desc, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { tickets, agentRuns } from "../db/schema.js";
import { logger } from "../shared/logger.js";

export interface FollowUpContext {
  previousRunId: string;
  branchName: string;
  prUrl: string;
  prNumber: number;
  targetRepo: string;
}

export async function detectFollowUp(
  db: NodePgDatabase<any>,
  tenantId: string,
  source: string,
  threadId: string | undefined,
): Promise<FollowUpContext | null> {
  if (!threadId) return null;

  const log = logger.child({ tenantId, source, threadId });

  try {
    // Find the most recent successful agent run for this thread
    const result = await db
      .select({
        runId: agentRuns.id,
        branchName: agentRuns.branchName,
        prUrl: agentRuns.prUrl,
        prNumber: agentRuns.prNumber,
        targetRepo: agentRuns.targetRepo,
      })
      .from(agentRuns)
      .innerJoin(tickets, eq(agentRuns.ticketId, tickets.id))
      .where(
        and(
          eq(tickets.tenantId, tenantId),
          eq(tickets.source, source),
          eq(tickets.threadId, threadId),
          inArray(agentRuns.status, ["pr_created", "pr_updated"]),
          isNotNull(agentRuns.branchName),
        ),
      )
      .orderBy(desc(agentRuns.completedAt))
      .limit(1);

    if (result.length === 0) {
      return null;
    }

    const row = result[0];

    if (!row.branchName || !row.prUrl || !row.prNumber || !row.targetRepo) {
      return null;
    }

    log.info(
      { previousRunId: row.runId, branchName: row.branchName, prNumber: row.prNumber },
      "Follow-up detected for existing PR",
    );

    return {
      previousRunId: row.runId,
      branchName: row.branchName,
      prUrl: row.prUrl,
      prNumber: row.prNumber,
      targetRepo: row.targetRepo,
    };
  } catch (err) {
    log.warn({ error: err }, "Failed to detect follow-up, continuing as new ticket");
    return null;
  }
}
