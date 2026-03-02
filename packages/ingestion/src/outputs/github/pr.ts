import type { Octokit } from "@octokit/rest";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { OutputChannel, OutputPayload } from "../types.js";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import * as schema from "../../db/schema.js";
import { getOctokitForTenant } from "./tenant-auth.js";
import { pushToExistingBranch, addPrComment } from "./pr-updater.js";
import { logger } from "../../shared/logger.js";
import { GitHubApiError } from "../../shared/errors.js";

export class GitHubPRChannel implements OutputChannel {
  readonly channelId = "github-pr";

  constructor(
    private config: Config,
    private db: NodePgDatabase<typeof schema>,
    private credentialResolver?: CredentialResolver,
  ) {}

  canHandle(payload: OutputPayload): boolean {
    return (
      (payload.type === "pr_created" || payload.type === "pr_updated") &&
      !!payload.filesChanged &&
      Object.values(payload.filesChanged).some((files) => files.length > 0) &&
      !!payload.targetRepos?.length &&
      !!payload.branchName
    );
  }

  async deliver(payload: OutputPayload): Promise<void> {
    if (payload.type === "pr_updated" && payload.isFollowUp) {
      return this.deliverUpdate(payload);
    }
    return this.deliverCreate(payload);
  }

  private async deliverUpdate(payload: OutputPayload): Promise<void> {
    const log = logger.child({ channel: this.channelId, ticketId: payload.ticketId });
    const octokit = await getOctokitForTenant(this.config, this.db, payload.tenantId, this.credentialResolver);
    const branchName = payload.branchName!;

    for (const repoFullName of payload.targetRepos!) {
      const repoFiles = payload.filesChanged?.[repoFullName];
      if (!repoFiles?.length) continue;

      const [owner, repo] = repoFullName.split("/");
      const repoLog = log.child({ owner, repo });

      try {
        const commitMessage = payload.prTitle ?? `follow-up: ticket ${payload.ticketId}`;

        await pushToExistingBranch(
          octokit,
          owner,
          repo,
          branchName,
          repoFiles,
          commitMessage,
        );

        // Add a comment to the existing PR noting the follow-up changes
        const prNumber = payload.followUpPrNumber;
        if (prNumber) {
          const fileList = repoFiles.map((f) => `- \`${f.path}\` (${f.status})`).join("\n");
          await addPrComment(
            octokit,
            owner,
            repo,
            prNumber,
            `## Follow-up changes pushed\n\n${fileList}\n\n---\n*Ticket ID: ${payload.ticketId}*`,
          );
        }

        // Set payload fields for downstream notifiers
        if (payload.followUpPrUrl) {
          payload.prUrl = payload.followUpPrUrl;
          payload.prNumber = payload.followUpPrNumber;
          if (!payload.prUrls) payload.prUrls = {};
          if (!payload.prNumbers) payload.prNumbers = {};
          payload.prUrls[repoFullName] = payload.followUpPrUrl;
          payload.prNumbers[repoFullName] = payload.followUpPrNumber!;
        }

        repoLog.info(
          { branchName, prNumber },
          "Follow-up changes pushed to existing PR",
        );
      } catch (err: any) {
        repoLog.error({ error: err.message }, "Failed to push follow-up changes");
        throw new GitHubApiError(`Failed to update PR for ${repoFullName}: ${err.message}`);
      }
    }
  }

  private async deliverCreate(payload: OutputPayload): Promise<void> {
    const log = logger.child({ channel: this.channelId, ticketId: payload.ticketId });
    const octokit = await getOctokitForTenant(this.config, this.db, payload.tenantId, this.credentialResolver);
    const branchName = payload.branchName!;

    payload.prUrls = {};
    payload.prNumbers = {};

    for (const repoFullName of payload.targetRepos!) {
      const repoFiles = payload.filesChanged?.[repoFullName];
      if (!repoFiles?.length) continue;

      const [owner, repo] = repoFullName.split("/");
      const repoLog = log.child({ owner, repo });

      try {
        // Check if branch already exists (idempotency)
        try {
          await octokit.rest.git.getRef({
            owner,
            repo,
            ref: `heads/${branchName}`,
          });
          repoLog.info({ branchName }, "Branch already exists, skipping PR creation");
          continue;
        } catch (err: any) {
          if (err.status !== 404) throw err;
          // Branch doesn't exist — continue
        }

        // Get base branch SHA
        const { data: baseRef } = await octokit.rest.git.getRef({
          owner,
          repo,
          ref: "heads/main",
        });
        const baseSha = baseRef.object.sha;

        // Get the base tree
        const { data: baseCommit } = await octokit.rest.git.getCommit({
          owner,
          repo,
          commit_sha: baseSha,
        });

        // Create blobs for each changed file
        const treeItems: Array<{
          path: string;
          mode: "100644";
          type: "blob";
          sha?: string;
        }> = [];

        for (const file of repoFiles) {
          if (file.status === "deleted") {
            treeItems.push({
              path: file.path,
              mode: "100644",
              type: "blob",
              sha: undefined, // null sha = delete
            });
            continue;
          }

          const { data: blob } = await octokit.rest.git.createBlob({
            owner,
            repo,
            content: Buffer.from(file.content).toString("base64"),
            encoding: "base64",
          });

          treeItems.push({
            path: file.path,
            mode: "100644",
            type: "blob",
            sha: blob.sha,
          });
        }

        // Create tree
        const { data: tree } = await octokit.rest.git.createTree({
          owner,
          repo,
          base_tree: baseCommit.tree.sha,
          tree: treeItems as any,
        });

        // Create commit
        const { data: commit } = await octokit.rest.git.createCommit({
          owner,
          repo,
          message: payload.prTitle ?? `fix: ticket ${payload.ticketId}`,
          tree: tree.sha,
          parents: [baseSha],
        });

        // Create branch
        await octokit.rest.git.createRef({
          owner,
          repo,
          ref: `refs/heads/${branchName}`,
          sha: commit.sha,
        });

        // Create PR
        const { data: pr } = await octokit.rest.pulls.create({
          owner,
          repo,
          title: payload.prTitle ?? `fix: ticket ${payload.ticketId}`,
          body:
            (payload.prBody ?? "") +
            `\n\n---\nTicket ID: ${payload.ticketId}\nSource: ${payload.source}`,
          head: branchName,
          base: "main",
          draft: true,
        });

        // Add labels
        await octokit.rest.issues.addLabels({
          owner,
          repo,
          issue_number: pr.number,
          labels: ["ai-generated", "ticket-to-pr"],
        });

        payload.prUrls[repoFullName] = pr.html_url;
        payload.prNumbers[repoFullName] = pr.number;

        // Set legacy single-repo fields to first PR for backward compat
        if (!payload.prUrl) {
          payload.prUrl = pr.html_url;
          payload.prNumber = pr.number;
        }

        repoLog.info(
          { prUrl: pr.html_url, prNumber: pr.number },
          "PR created successfully",
        );
      } catch (err: any) {
        repoLog.error({ error: err.message }, "Failed to create PR");
        throw new GitHubApiError(`Failed to create PR for ${repoFullName}: ${err.message}`);
      }
    }
  }
}
