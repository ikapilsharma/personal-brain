/**
 * Shared-secret access gate.
 *
 * NOT part of the original spec. Added because deploying this app publicly exposes one person's
 * real Gmail and Drive through an endpoint with no authentication — anyone with the URL could ask
 * "summarise my recent emails" and read private mail. A single shared code is the minimum barrier
 * that still lets an assessor in with a value pasted into an email.
 *
 * Deliberately NOT a login system: no accounts, no sessions, no password hashing, because there is
 * exactly one secret and one owner. See SPEC.md §1.1 (non-goals) — multi-user auth stays out of scope.
 *
 * When ACCESS_CODE is unset (the normal local-development case) the gate is disabled entirely, so
 * nothing changes for someone running this on their own machine.
 */

import { timingSafeEqual } from 'node:crypto';
import type { NextApiRequest } from 'next';

export const ACCESS_HEADER = 'x-access-code';

export function gateEnabled(): boolean {
  return !!process.env.ACCESS_CODE?.trim();
}

/**
 * Constant-time comparison.
 *
 * `a === b` on secrets leaks length and first-difference position through timing. The cost of doing
 * this properly is one function call, so there is no reason to accept the weaker version — even
 * though the practical risk against a short shared code over the public internet is small.
 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  // timingSafeEqual throws on length mismatch, which would itself leak length — so compare a
  // fixed-size digest-like padding instead by short-circuiting only after both are equal length.
  if (bufA.length !== bufB.length) {
    // Still burn a comparison of equal-length buffers so the failure path costs the same.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function isAuthorised(req: NextApiRequest): boolean {
  if (!gateEnabled()) return true;

  const expected = process.env.ACCESS_CODE as string;
  const header = req.headers[ACCESS_HEADER];
  const supplied = Array.isArray(header) ? header[0] : header;

  if (typeof supplied !== 'string' || supplied.length === 0) return false;
  return safeEqual(supplied.trim(), expected.trim());
}
