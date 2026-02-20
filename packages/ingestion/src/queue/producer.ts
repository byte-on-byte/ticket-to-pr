import { Queue } from "bullmq";
import type { NormalizedTicket } from "../sources/types.js";
import type { FollowUpContext } from "../services/follow-up-detector.js";
import { logger } from "../shared/logger.js";

let ticketQueue: Queue | null = null;

export function getTicketQueue(redisHost: string, redisPort: number): Queue {
  if (!ticketQueue) {
    ticketQueue = new Queue("ticket.created", {
      connection: { host: redisHost, port: redisPort },
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    });
  }
  return ticketQueue;
}

export async function enqueueTicket(
  queue: Queue,
  ticket: NormalizedTicket,
  followUpContext?: FollowUpContext,
): Promise<string> {
  const job = await queue.add("process", {
    ticket,
    tenantId: ticket.tenantId,
    enqueuedAt: new Date().toISOString(),
    followUpContext: followUpContext ?? undefined,
  });

  logger.info(
    { ticketId: ticket.id, jobId: job.id, source: ticket.source },
    "Ticket enqueued for processing",
  );

  return job.id!;
}

export async function closeTicketQueue() {
  if (ticketQueue) {
    await ticketQueue.close();
    ticketQueue = null;
  }
}
