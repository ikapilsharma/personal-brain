/**
 * GET /api/eval — run the eval suite. [SPEC.md R-6.5]
 *
 * Query params:
 *   mode=router|full|all   (default: router — fast and credential-free)
 *   only=id1,id2           run specific cases
 *
 * Full mode issues real Gmail/Drive/OpenAI calls, so it is opt-in rather than the default.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { DEFAULT_TEST_CASES, runEvals } from '../../lib/evalHarness';
import { errorMessage, log } from '../../lib/logger';
import { isAuthorised } from '../../lib/accessGate';

export const config = {
  api: {
    responseLimit: false,
  },
};

function param(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // full-mode evals query the real account, so the gate applies here too. [accessGate.ts]
  if (!isAuthorised(req)) {
    res.status(401).json({ error: 'Invalid access code.' });
    return;
  }

  const rawMode = param(req.query.mode) ?? 'router';
  if (!['router', 'full', 'all'].includes(rawMode)) {
    res.status(400).json({ error: 'mode must be one of: router, full, all' });
    return;
  }

  const only = param(req.query.only)
    ?.split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  try {
    const report = await runEvals(DEFAULT_TEST_CASES, {
      mode: rawMode as 'router' | 'full' | 'all',
      only,
    });

    // A failing or errored suite is reported as 200 with a failure summary: the request itself
    // succeeded. `npm run eval` reads report.failed to set its own exit code.
    res.status(200).json(report);
  } catch (error) {
    const message = errorMessage(error);
    log.error('EVAL', `suite crashed: ${message}`);
    res.status(500).json({ error: message });
  }
}
