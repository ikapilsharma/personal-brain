/**
 * POST /api/ask — the request lifecycle from [SPEC.md §3.1].
 *
 *   1. plan      queryRouter.planQuery         [SPEC.md R-4.3]
 *   2. execute   registry.executeToolCalls     [SPEC.md R-1.4, R-1.5]
 *   3. join      queryRouter.planFollowUp      [SPEC.md §3.2, R-4.2]  ← makes Tier 2 real
 *   4. reason    openai.streamAnswer           [SPEC.md R-3.2, R-5.*]
 *   5. persist   gbrain.storeQuery             [SPEC.md R-2.1]
 *
 * Responds as Server-Sent Events so the UI renders progressively.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { availableConnectors, connectorStatuses } from '../../connectors/registry';
import { retrieve } from '../../lib/pipeline';
import { isOpenAIConfigured, streamAnswer } from '../../lib/openai';
import { brainStorage } from '../../lib/gbrain';
import { errorMessage, log } from '../../lib/logger';
import { isAuthorised } from '../../lib/accessGate';
import type { ConnectorName, QueryPlan, ToolResult } from '../../types';

export const config = {
  api: {
    responseLimit: false,
  },
};

type SseEvent =
  | { type: 'plan'; plan: QueryPlan }
  | { type: 'trace'; pass: 1 | 2; calls: TraceEntry[] }
  | { type: 'chunk'; chunk: string }
  | { type: 'error'; message: string }
  | { type: 'done'; recordId: string; tier: QueryPlan['queryType']; connectors: ConnectorName[] };

interface TraceEntry {
  connector: ConnectorName;
  tool: string;
  purpose: string;
  ok: boolean;
  itemCount: number;
  latencyMs: number;
  error?: string;
}

function toTrace(results: ToolResult[]): TraceEntry[] {
  return results.map((r) => ({
    connector: r.connector,
    tool: r.tool,
    purpose: r.purpose,
    ok: r.ok,
    itemCount: r.itemCount,
    latencyMs: r.latencyMs,
    error: r.error,
  }));
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // Reject before any connector runs, so an unauthorised caller can never cause a fetch of
  // personal data. Only active when ACCESS_CODE is set (i.e. on the public deployment).
  if (!isAuthorised(req)) {
    log.warn('ASK', 'rejected: missing or invalid access code');
    res.status(401).json({ error: 'Invalid access code.' });
    return;
  }

  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question) {
    res.status(400).json({ error: 'Body must include a non-empty "question" string.' });
    return;
  }

  // SSE headers. `no-transform` and `X-Accel-Buffering: no` stop intermediate proxies
  // (including Vercel's edge) from buffering the stream into a single delivery.
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  req.on('close', () => {
    closed = true;
  });

  const send = (event: SseEvent) => {
    if (closed) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const finish = () => {
    if (!closed) res.write('data: [DONE]\n\n');
    res.end();
  };

  log.info('ASK', `question: ${question}`);
  const started = Date.now();

  try {
    /* ---------- Preconditions, reported rather than thrown [SPEC.md R-1.5] ---------- */

    if (availableConnectors().length === 0) {
      const missing = connectorStatuses()
        .filter((s) => !s.configured)
        .map((s) => `${s.name} (needs ${s.missing.join(', ')})`)
        .join('; ');
      send({
        type: 'error',
        message: `No connectors are configured, so I have nothing to search. Missing: ${missing}. See README.md for setup.`,
      });
      finish();
      return;
    }

    if (!isOpenAIConfigured()) {
      send({
        type: 'error',
        message:
          'OPENAI_API_KEY is not set, so I can retrieve data but cannot synthesise an answer. Add it to .env.local and restart.',
      });
      finish();
      return;
    }

    /* ---------- 1-3. Plan, execute, join (shared with the eval harness) ---------- */

    const outcome = await retrieve(question, {
      onPlan: (plan) => send({ type: 'plan', plan }),
      onPass: (pass, results) => send({ type: 'trace', pass, calls: toTrace(results) }),
    });

    const { plan: finalPlan, evidence, connectorsUsed } = outcome;

    /* ---------- 4. Reason ---------- */

    let answer = '';
    try {
      for await (const chunk of streamAnswer(question, finalPlan, evidence)) {
        answer += chunk;
        send({ type: 'chunk', chunk });
        if (closed) break;
      }
    } catch (error) {
      const message = errorMessage(error);
      log.error('ASK', `synthesis failed: ${message}`);
      send({ type: 'error', message: `Synthesis failed: ${message}` });
      finish();
      return;
    }

    /* ---------- 5. Persist [SPEC.md R-2.1] ---------- */

    const record = await brainStorage.storeQuery({ question, plan: finalPlan, evidence, answer });

    log.info(
      'ASK',
      `done in ${Date.now() - started}ms — ${finalPlan.queryType} via [${connectorsUsed.join(', ')}]`,
    );

    send({
      type: 'done',
      recordId: record.id,
      tier: finalPlan.queryType,
      connectors: connectorsUsed,
    });
    finish();
  } catch (error) {
    const message = errorMessage(error);
    log.error('ASK', `unhandled failure: ${message}`);
    if (res.headersSent) {
      send({ type: 'error', message });
      finish();
    } else {
      res.status(500).json({ error: message });
    }
  }
}
