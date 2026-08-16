/**
 * GET /api/history — recent queries from the brain store. [SPEC.md R-2.6]
 *
 * Params: limit (default 10, max 100), similarTo (rank past queries against a question).
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { brainStorage, getBrainStore } from '../../lib/gbrain';
import { errorMessage, log } from '../../lib/logger';
import { isAuthorised } from '../../lib/accessGate';

function param(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // History records contain answers derived from personal mail and files. [accessGate.ts]
  if (!isAuthorised(req)) {
    res.status(401).json({ error: 'Invalid access code.' });
    return;
  }

  const limitRaw = Number(param(req.query.limit) ?? 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 100) : 10;
  const similarTo = param(req.query.similarTo);

  try {
    const store = await getBrainStore();

    if (similarTo) {
      const similar = await brainStorage.findSimilarQueries(similarTo, limit);
      res.status(200).json({
        store: { kind: store.kind, description: store.describe() },
        mode: 'similar',
        count: similar.length,
        records: similar.map((record) => ({
          id: record.id,
          query: record.query,
          score: Number(record.score.toFixed(3)),
          timestamp: record.timestamp,
          tier: record.plan?.queryType,
          answer: record.answer,
        })),
      });
      return;
    }

    const records = await brainStorage.getHistory(limit);

    res.status(200).json({
      store: { kind: store.kind, description: store.describe() },
      mode: 'recent',
      count: records.length,
      records: records.map((record) => ({
        id: record.id,
        query: record.query,
        timestamp: record.timestamp,
        tier: record.plan?.queryType,
        connectors: record.plan?.connectors ?? [],
        reasoning: record.reasoning,
        answer: record.answer,
        toolCalls: record.results.flatMap((bundle) =>
          bundle.calls.map((call) => ({
            source: bundle.source,
            tool: call.tool,
            ok: call.ok,
            itemCount: call.itemCount,
          })),
        ),
      })),
    });
  } catch (error) {
    const message = errorMessage(error);
    log.error('BRAIN', `history request failed: ${message}`);
    res.status(500).json({ error: message });
  }
}
