#!/usr/bin/env node

/**
 * One-time setup script to get a Google Chat OAuth refresh token.
 *
 * Prerequisites:
 *   1. Go to GCP Console → APIs & Services → Credentials
 *   2. Create an OAuth 2.0 Client ID (type: "Desktop app")
 *   3. Note the Client ID and Client Secret
 *
 * Usage:
 *   node scripts/gchat-oauth-setup.mjs <client_id> <client_secret>
 */

import { OAuth2Client } from "google-auth-library";
import { createServer } from "http";
import { URL } from "url";

const SCOPES = ["https://www.googleapis.com/auth/chat.messages.readonly"];
const PORT = 8085;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;

const clientId = process.argv[2];
const clientSecret = process.argv[3];

if (!clientId || !clientSecret) {
  console.error("Usage: node scripts/gchat-oauth-setup.mjs <client_id> <client_secret>");
  console.error("");
  console.error("To get these values:");
  console.error("  1. Go to https://console.cloud.google.com/apis/credentials");
  console.error('  2. Create an OAuth 2.0 Client ID (type: "Desktop app")');
  console.error("  3. Copy the Client ID and Client Secret");
  process.exit(1);
}

const oauth2Client = new OAuth2Client(clientId, clientSecret, REDIRECT_URI);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: "offline",
  scope: SCOPES,
  prompt: "consent",
});

// Start a temporary server to receive the callback
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname !== "/callback") {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error) {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<h2>Authorization failed</h2><p>${error}</p><p>You can close this tab.</p>`);
    console.error(`\nAuthorization failed: ${error}`);
    server.close();
    process.exit(1);
  }

  if (!code) {
    res.writeHead(400, { "Content-Type": "text/html" });
    res.end("<h2>Missing authorization code</h2>");
    return;
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);

    if (!tokens.refresh_token) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h2>No refresh token returned</h2><p>Try revoking access and running again.</p>");
      console.error("\nNo refresh token returned.");
      server.close();
      process.exit(1);
    }

    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h2>Success!</h2><p>You can close this tab and return to the terminal.</p>");

    console.log("\n\nAdd these to your packages/ingestion/.env:\n");
    console.log(`GCHAT_OAUTH_CLIENT_ID=${clientId}`);
    console.log(`GCHAT_OAUTH_CLIENT_SECRET=${clientSecret}`);
    console.log(`GCHAT_OAUTH_REFRESH_TOKEN=${tokens.refresh_token}`);
    console.log("\nDone! Restart the ingestion service to use the new credentials.");
  } catch (err) {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<h2>Token exchange failed</h2><p>${err.message}</p>`);
    console.error("\nFailed to exchange code for tokens:", err.message);
  }

  server.close();
  process.exit(0);
});

server.listen(PORT, () => {
  console.log(`\nListening on http://localhost:${PORT} for OAuth callback...\n`);
  console.log("Open this URL in your browser:\n");
  console.log(`  ${authUrl}\n`);
  console.log("Sign in with a Google Workspace admin account and grant access.");
});
