export type OutputType =
  | "resolved"
  | "answered"
  | "pr_created"
  | "pr_updated"
  | "failed"
  | "needs_human"
  | "needs_input";

export interface OutputPayload {
  type: OutputType;
  ticketId: string;
  tenantId: string;
  source: string;
  classification: string;

  // For config resolutions
  configResolution?: string;

  // For PR creation (legacy diff-return model)
  diffs?: Record<string, string>;
  filesChanged?: Record<string, Array<{
    path: string;
    content: string;
    status: "added" | "modified" | "deleted";
  }>>;
  targetRepos?: string[];
  branchName?: string;
  prTitle?: string;
  prBody?: string;

  // For notifications
  prUrl?: string;
  prNumber?: number;
  prUrls?: Record<string, string>;
  prNumbers?: Record<string, number>;
  failureReason?: string;

  // Follow-up fields
  isFollowUp?: boolean;
  followUpPrUrl?: string;
  followUpPrNumber?: number;

  // Reply metadata from source
  replyMetadata?: Record<string, unknown>;

  // Agent-push PR fields (agent created PR directly)
  agentCreatedPr?: boolean;
  filesChangedSummary?: Record<string, Array<{ path: string; status: string }>>;

  // Non-PR response (for resolved/answered outcomes)
  agentResponse?: string;

  // Needs-input (agent is asking user a question)
  agentQuestion?: string;
  sessionId?: string;
}

export interface OutputDeliveryFailure {
  channelId: string;
  error: string;
}

export interface OutputDispatchResult {
  attemptedChannels: string[];
  successfulChannels: string[];
  failures: OutputDeliveryFailure[];
}

export interface OutputChannel {
  readonly channelId: string;
  canHandle(payload: OutputPayload): boolean;
  deliver(payload: OutputPayload): Promise<void>;
}
