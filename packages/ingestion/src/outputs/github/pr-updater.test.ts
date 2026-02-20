import { describe, it, expect, vi, beforeEach } from "vitest";
import { pushToExistingBranch, addPrComment } from "./pr-updater.js";

describe("pushToExistingBranch", () => {
  let mockOctokit: any;

  beforeEach(() => {
    mockOctokit = {
      rest: {
        git: {
          getRef: vi.fn().mockResolvedValue({
            data: { object: { sha: "tip-sha-123" } },
          }),
          getCommit: vi.fn().mockResolvedValue({
            data: { tree: { sha: "tree-sha-123" } },
          }),
          createBlob: vi.fn().mockResolvedValue({
            data: { sha: "blob-sha-456" },
          }),
          createTree: vi.fn().mockResolvedValue({
            data: { sha: "new-tree-sha" },
          }),
          createCommit: vi.fn().mockResolvedValue({
            data: { sha: "new-commit-sha" },
          }),
          updateRef: vi.fn().mockResolvedValue({}),
        },
      },
    };
  });

  it("pushes a new commit to an existing branch", async () => {
    const result = await pushToExistingBranch(
      mockOctokit,
      "acme",
      "web-app",
      "ticket-to-pr/abc12345",
      [{ path: "src/fix.ts", content: "fixed!", status: "modified" }],
      "follow-up: additional fix",
    );

    expect(result.commitSha).toBe("new-commit-sha");

    expect(mockOctokit.rest.git.getRef).toHaveBeenCalledWith({
      owner: "acme",
      repo: "web-app",
      ref: "heads/ticket-to-pr/abc12345",
    });

    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledWith({
      owner: "acme",
      repo: "web-app",
      content: expect.any(String),
      encoding: "base64",
    });

    expect(mockOctokit.rest.git.createCommit).toHaveBeenCalledWith({
      owner: "acme",
      repo: "web-app",
      message: "follow-up: additional fix",
      tree: "new-tree-sha",
      parents: ["tip-sha-123"],
    });

    expect(mockOctokit.rest.git.updateRef).toHaveBeenCalledWith({
      owner: "acme",
      repo: "web-app",
      ref: "heads/ticket-to-pr/abc12345",
      sha: "new-commit-sha",
    });
  });

  it("handles deleted files with undefined sha", async () => {
    await pushToExistingBranch(
      mockOctokit,
      "acme",
      "web-app",
      "ticket-to-pr/abc12345",
      [{ path: "src/old.ts", content: "", status: "deleted" }],
      "remove old file",
    );

    // createBlob should NOT be called for deleted files
    expect(mockOctokit.rest.git.createBlob).not.toHaveBeenCalled();

    // createTree should include the file with undefined sha
    expect(mockOctokit.rest.git.createTree).toHaveBeenCalledWith(
      expect.objectContaining({
        tree: [
          {
            path: "src/old.ts",
            mode: "100644",
            type: "blob",
            sha: undefined,
          },
        ],
      }),
    );
  });

  it("handles mixed add/modify/delete operations", async () => {
    await pushToExistingBranch(
      mockOctokit,
      "acme",
      "web-app",
      "ticket-to-pr/abc12345",
      [
        { path: "src/new.ts", content: "new file", status: "added" },
        { path: "src/fix.ts", content: "fixed", status: "modified" },
        { path: "src/old.ts", content: "", status: "deleted" },
      ],
      "mixed changes",
    );

    // createBlob called for added + modified = 2 calls
    expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledTimes(2);
  });
});

describe("addPrComment", () => {
  it("creates a comment on the PR", async () => {
    const mockOctokit = {
      rest: {
        issues: {
          createComment: vi.fn().mockResolvedValue({}),
        },
      },
    } as any;

    await addPrComment(mockOctokit, "acme", "web-app", 42, "Follow-up changes pushed");

    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalledWith({
      owner: "acme",
      repo: "web-app",
      issue_number: 42,
      body: "Follow-up changes pushed",
    });
  });
});
