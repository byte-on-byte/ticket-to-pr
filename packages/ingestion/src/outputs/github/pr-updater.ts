import type { Octokit } from "@octokit/rest";
import { logger } from "../../shared/logger.js";

interface FileChange {
  path: string;
  content: string;
  status: "added" | "modified" | "deleted";
}

export async function pushToExistingBranch(
  octokit: Octokit,
  owner: string,
  repo: string,
  branchName: string,
  files: FileChange[],
  commitMessage: string,
): Promise<{ commitSha: string }> {
  const log = logger.child({ owner, repo, branchName });

  // Get current branch tip SHA
  const { data: branchRef } = await octokit.rest.git.getRef({
    owner,
    repo,
    ref: `heads/${branchName}`,
  });
  const tipSha = branchRef.object.sha;

  // Get the tree of the current tip commit
  const { data: tipCommit } = await octokit.rest.git.getCommit({
    owner,
    repo,
    commit_sha: tipSha,
  });

  // Create blobs for each changed file
  const treeItems: Array<{
    path: string;
    mode: "100644";
    type: "blob";
    sha?: string;
  }> = [];

  for (const file of files) {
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

  // Create new tree based on current commit's tree
  const { data: tree } = await octokit.rest.git.createTree({
    owner,
    repo,
    base_tree: tipCommit.tree.sha,
    tree: treeItems as any,
  });

  // Create new commit with parent = current branch tip
  const { data: commit } = await octokit.rest.git.createCommit({
    owner,
    repo,
    message: commitMessage,
    tree: tree.sha,
    parents: [tipSha],
  });

  // Update branch ref to point to new commit
  await octokit.rest.git.updateRef({
    owner,
    repo,
    ref: `heads/${branchName}`,
    sha: commit.sha,
  });

  log.info(
    { commitSha: commit.sha, fileCount: files.length },
    "Pushed new commit to existing branch",
  );

  return { commitSha: commit.sha };
}

export async function addPrComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
): Promise<void> {
  await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body,
  });
}
