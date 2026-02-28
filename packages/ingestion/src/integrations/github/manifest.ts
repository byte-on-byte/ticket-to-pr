/**
 * Builds the GitHub App manifest JSON for the one-click app creation flow.
 * See: https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
export function buildGitHubAppManifest(baseUrl: string, appName?: string): Record<string, unknown> {
  return {
    name: appName || "ticket-to-pr",
    url: baseUrl,
    hook_attributes: {
      url: `${baseUrl}/webhooks/github/app`,
      active: true,
    },
    callback_urls: [`${baseUrl}/api/admin/integrations/github/callback`],
    setup_url: `${baseUrl}/admin/`,
    redirect_url: `${baseUrl}/api/admin/integrations/github/callback`,
    public: false,
    default_permissions: {
      contents: "write",
      pull_requests: "write",
      metadata: "read",
      issues: "read",
    },
    // Note: installation and installation_repositories events are
    // automatically delivered to all GitHub Apps — no subscription needed.
    default_events: [
      "pull_request",
    ],
  };
}
