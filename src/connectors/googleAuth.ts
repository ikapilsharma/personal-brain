/**
 * Shared Google OAuth2 client for the Gmail and Drive connectors.
 * [SPEC.md R-1.1, R-1.2] Both connectors authenticate as the single brain owner using an offline
 * refresh token, which googleapis exchanges for access tokens automatically.
 */

import { google } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';

/** Read-only scopes. The brain never writes to the user's account. */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
];

export const GOOGLE_ENV_VARS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REFRESH_TOKEN',
] as const;

/** Which Google env vars are absent. Empty array means fully configured. [SPEC.md R-1.5] */
export function missingGoogleConfig(): string[] {
  return GOOGLE_ENV_VARS.filter((key) => {
    const value = process.env[key];
    return !value || value.trim() === '';
  });
}

export function isGoogleConfigured(): boolean {
  return missingGoogleConfig().length === 0;
}

let cachedClient: OAuth2Client | null = null;
let cachedFingerprint = '';

/**
 * Build (and memoise) the OAuth2 client. Memoising matters because googleapis caches the
 * short-lived access token on the client instance; constructing a fresh client per request
 * would force a token refresh round-trip on every single tool call.
 */
export function getGoogleAuth(): OAuth2Client {
  const missing = missingGoogleConfig();
  if (missing.length > 0) {
    throw new Error(
      `Google credentials missing: ${missing.join(', ')}. Run \`npm run auth:google\` to mint a refresh token.`,
    );
  }

  const clientId = process.env.GOOGLE_CLIENT_ID as string;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET as string;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN as string;

  const fingerprint = `${clientId}:${refreshToken.slice(-12)}`;
  if (cachedClient && cachedFingerprint === fingerprint) return cachedClient;

  const client = new google.auth.OAuth2(
    clientId,
    clientSecret,
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/oauth2callback',
  );
  client.setCredentials({ refresh_token: refreshToken });

  cachedClient = client;
  cachedFingerprint = fingerprint;
  return client;
}
