import { describe, it, expect, vi, beforeEach } from "vitest";
import { GitHubPRChannel } from "./pr.js";
import type { OutputPayload } from "../types.js";
import type { Config } from "../../config.js";

// Mock tenant-auth (the actual module used by pr.ts)
vi.mock("./tenant-auth.js", () => ({
  getOctokitForTenant: vi.fn(),
}));

import { getOctokitForTenant } from "./tenant-auth.js";

function makePayload(overrides: Partial<OutputPayload> = {}): OutputPayload {
  return {
    type: "pr_created",
    ticketId: "test-uuid-1234",
    tenantId: "acme",
    source: "zendesk",
    classification: "bug",
    targetRepos: ["acme/web-app"],
    branchName: "ticket-to-pr/test-uui",
    prTitle: "fix: Login form broken",
    prBody: "Fixes the login form issue",
    filesChanged: {
      "acme/web-app": [
        {
          path: "src/login.ts",
          content: 'export function login() { return "fixed"; }',
          status: "modified",
        },
      ],
    },
    ...overrides,
  };
}

const mockConfig = {} as Config;
const mockDb = {} as any;

describe("GitHubPRChannel", () => {
  let channel: GitHubPRChannel;
  let mockOctokit: any;

  beforeEach(() => {
    mockOctokit = {
      rest: {
        git: {
          getRef: vi.fn(),
          getCommit: vi.fn(),
          createBlob: vi.fn(),
          createTree: vi.fn(),
          createCommit: vi.fn(),
          createRef: vi.fn(),
        },
        pulls: {
          create: vi.fn(),
        },
        issues: {
          addLabels: vi.fn(),
        },
      },
    };

    vi.mocked(getOctokitForTenant).mockResolvedValue(mockOctokit);
    channel = new GitHubPRChannel(mockConfig, mockDb);
  });

  describe("canHandle", () => {
    it("returns true for pr_created with files and repo", () => {
      expect(channel.canHandle(makePayload())).toBe(true);
    });

    it("returns false for resolved type", () => {
      expect(channel.canHandle(makePayload({ type: "resolved" }))).toBe(false);
    });

    it("returns false without filesChanged", () => {
      expect(
        channel.canHandle(makePayload({ filesChanged: undefined })),
      ).toBe(false);
    });

    it("returns false without targetRepos", () => {
      expect(
        channel.canHandle(makePayload({ targetRepos: undefined })),
      ).toBe(false);
    });
  });

  describe("deliver", () => {
    it("creates PR with correct API call sequence", async () => {
      // Branch doesn't exist
      mockOctokit.rest.git.getRef
        .mockRejectedValueOnce({ status: 404 })
        .mockResolvedValueOnce({
          data: { object: { sha: "base-sha-123" } },
        });

      mockOctokit.rest.git.getCommit.mockResolvedValue({
        data: { tree: { sha: "tree-sha-123" } },
      });

      mockOctokit.rest.git.createBlob.mockResolvedValue({
        data: { sha: "blob-sha-123" },
      });

      mockOctokit.rest.git.createTree.mockResolvedValue({
        data: { sha: "new-tree-sha" },
      });

      mockOctokit.rest.git.createCommit.mockResolvedValue({
        data: { sha: "commit-sha-123" },
      });

      mockOctokit.rest.git.createRef.mockResolvedValue({});

      mockOctokit.rest.pulls.create.mockResolvedValue({
        data: { html_url: "https://github.com/acme/web-app/pull/1", number: 1 },
      });

      mockOctokit.rest.issues.addLabels.mockResolvedValue({});

      const payload = makePayload();
      await channel.deliver(payload);

      expect(mockOctokit.rest.git.createBlob).toHaveBeenCalledWith({
        owner: "acme",
        repo: "web-app",
        content: expect.any(String),
        encoding: "base64",
      });

      expect(mockOctokit.rest.pulls.create).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: "acme",
          repo: "web-app",
          title: "fix: Login form broken",
          draft: true,
        }),
      );

      expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalledWith(
        expect.objectContaining({
          labels: ["ai-generated", "ticket-to-pr"],
        }),
      );

      expect(payload.prUrl).toBe(
        "https://github.com/acme/web-app/pull/1",
      );
      expect(payload.prNumber).toBe(1);
    });

    it("skips if branch already exists (idempotency)", async () => {
      mockOctokit.rest.git.getRef.mockResolvedValueOnce({
        data: { object: { sha: "existing-sha" } },
      });

      await channel.deliver(makePayload());

      expect(mockOctokit.rest.pulls.create).not.toHaveBeenCalled();
    });
  });
});
