#!/usr/bin/env node
/**
 * One-time helper: mint a Google OAuth refresh token for Gmail + Drive.
 *
 *   npm run auth:google
 *
 * Reads GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET from .env.local, opens the consent screen,
 * captures the callback on a temporary localhost server, and prints the refresh token to paste
 * back into .env.local.
 *
 * The redirect URI defaults to http://localhost:53682/oauth2callback rather than port 3000 so it
 * does not collide with `npm run dev`. Whatever you use must be registered as an Authorized
 * redirect URI on the OAuth client in Google Cloud Console.
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { google } from 'googleapis';

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
];

/** Minimal .env parser — avoids adding a dotenv dependency for a one-shot script. */
function loadEnvFile(path) {
  try {
    const raw = readFileSync(path, 'utf-8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    /* file is optional */
  }
}

loadEnvFile('.env.local');
loadEnvFile('.env');

const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
const redirectUri = process.env.GOOGLE_REDIRECT_URI?.trim() || 'http://localhost:53682/oauth2callback';

if (!clientId || !clientSecret) {
  console.error(`
Missing credentials.

Add these to .env.local first, from Google Cloud Console → APIs & Services → Credentials
(create an OAuth 2.0 Client ID of type "Web application"):

  GOOGLE_CLIENT_ID=...
  GOOGLE_CLIENT_SECRET=...

Also enable the Gmail API and the Google Drive API for the project, and register
${redirectUri} as an Authorized redirect URI.
`);
  process.exit(1);
}

const callbackUrl = new URL(redirectUri);
const port = Number(callbackUrl.port || 80);
const oauth2 = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

const authUrl = oauth2.generateAuthUrl({
  access_type: 'offline',
  scope: SCOPES,
  // Force the consent screen: Google only returns a refresh token on first consent, so a repeat
  // run without this yields tokens with no refresh_token and a confusing "it worked but is empty".
  prompt: 'consent',
});

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, `http://localhost:${port}`);
  if (requestUrl.pathname !== callbackUrl.pathname) {
    res.writeHead(404).end('Not found');
    return;
  }

  const error = requestUrl.searchParams.get('error');
  if (error) {
    res.writeHead(400, { 'Content-Type': 'text/html' }).end(`<h1>Authorisation failed</h1><p>${error}</p>`);
    console.error(`\nAuthorisation failed: ${error}`);
    server.close();
    process.exit(1);
  }

  const code = requestUrl.searchParams.get('code');
  if (!code) {
    res.writeHead(400).end('Missing code');
    return;
  }

  try {
    const { tokens } = await oauth2.getToken(code);

    if (!tokens.refresh_token) {
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end('<h1>No refresh token returned</h1><p>Revoke prior access and try again.</p>');
      console.error(`
No refresh_token was returned. This happens when the app was already authorised.
Revoke it at https://myaccount.google.com/permissions and run this again.
`);
      server.close();
      process.exit(1);
    }

    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<h1>Done</h1><p>Refresh token captured. You can close this tab and return to the terminal.</p>');

    console.log(`
────────────────────────────────────────────────────────────────
Success. Add this line to .env.local:

GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}
────────────────────────────────────────────────────────────────
`);

    server.close();
    process.exit(0);
  } catch (err) {
    res.writeHead(500).end('Token exchange failed');
    console.error('\nToken exchange failed:', err?.message || err);
    server.close();
    process.exit(1);
  }
});

server.listen(port, () => {
  console.log(`
Listening on ${redirectUri}

Open this URL in your browser and grant read-only access to Gmail and Drive:

${authUrl}
`);
});
