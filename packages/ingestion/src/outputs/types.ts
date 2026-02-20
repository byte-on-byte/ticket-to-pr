export type OutputType = "resolved" | "pr_created" | "pr_updated" | "failed" | "needs_human";

export interface OutputPayload {
  type: OutputType;
  ticketId: string;
  tenantId: string;
  source: string;
  classification: string;

  // For config resolutions
  configResolution?: string;

  // For PR creation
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
}

export interface OutputChannel {
  readonly channelId: string;
  canHandle(payload: OutputPayload): boolean;
  deliver(payload: OutputPayload): Promise<void>;
}
