import type {
  OutputChannel,
  OutputDispatchResult,
  OutputPayload,
} from "./types.js";
import { logger } from "../shared/logger.js";

export class OutputRegistry {
  private channels: OutputChannel[] = [];

  register(channel: OutputChannel): void {
    this.channels.push(channel);
    logger.info({ channelId: channel.channelId }, "Output channel registered");
  }

  getAll(): OutputChannel[] {
    return [...this.channels];
  }

  async dispatch(payload: OutputPayload): Promise<OutputDispatchResult> {
    const applicableChannels = this.channels.filter((ch) =>
      ch.canHandle(payload),
    );
    const dispatchResult: OutputDispatchResult = {
      attemptedChannels: applicableChannels.map((channel) => channel.channelId),
      successfulChannels: [],
      failures: [],
    };

    logger.info(
      {
        ticketId: payload.ticketId,
        type: payload.type,
        channelCount: applicableChannels.length,
      },
      "Dispatching to output channels",
    );

    // Run action channels (e.g. PR creation) first so they can enrich the
    // payload with URLs/numbers before notification channels read them.
    const actionChannels = applicableChannels.filter((ch) =>
      ch.channelId.endsWith("-pr"),
    );
    const notifyChannels = applicableChannels.filter(
      (ch) => !ch.channelId.endsWith("-pr"),
    );

    // Phase 1: actions (sequential — enriches payload)
    for (const ch of actionChannels) {
      try {
        await ch.deliver(payload);
        dispatchResult.successfulChannels.push(ch.channelId);
      } catch (err) {
        logger.error(
          { channelId: ch.channelId, error: err, ticketId: payload.ticketId },
          "Output channel delivery failed",
        );
        dispatchResult.failures.push({
          channelId: ch.channelId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Phase 2: notifications (parallel)
    const results = await Promise.allSettled(
      notifyChannels.map((ch) => ch.deliver(payload)),
    );

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const channel = notifyChannels[i];
      if (result.status === "rejected") {
        logger.error(
          {
            channelId: channel.channelId,
            error: result.reason,
            ticketId: payload.ticketId,
          },
          "Output channel delivery failed",
        );
        dispatchResult.failures.push({
          channelId: channel.channelId,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      } else {
        dispatchResult.successfulChannels.push(channel.channelId);
      }
    }

    return dispatchResult;
  }
}
