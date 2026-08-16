/**
 * GET /api/health — what is actually wired up right now.
 *
 * Exists so a demo can show connector status honestly instead of asserting it, and so setup
 * problems are diagnosable without reading server logs. [SPEC.md R-1.5, R-3.4]
 * Also exposes the prompt iteration log for the harness-engineering write-up. [SPEC.md R-6.4]
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { allToolDefinitions, connectorStatuses } from '../../connectors/registry';
import { DEFAULT_MODEL, isOpenAIConfigured } from '../../lib/openai';
import { getBrainStore } from '../../lib/gbrain';
import { activePlannerPrompt, activeSynthesisPrompt, promptIterationLog } from '../../lib/prompts';
import { DEFAULT_TEST_CASES } from '../../lib/evalHarness';
import { errorMessage } from '../../lib/logger';
import { gateEnabled } from '../../lib/accessGate';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const connectors = connectorStatuses();

  let store = { kind: 'unknown', description: 'unavailable' };
  try {
    const brain = await getBrainStore();
    store = { kind: brain.kind, description: brain.describe() };
  } catch (error) {
    store = { kind: 'error', description: errorMessage(error) };
  }

  const ready = connectors.some((c) => c.configured) && isOpenAIConfigured();

  res.status(200).json({
    ready,
    // Public: tells the UI whether to show the access gate. Never exposes the code itself.
    gated: gateEnabled(),
    connectors,
    tools: allToolDefinitions().map((tool) => ({
      name: tool.name,
      connector: tool.connector,
      required: tool.parameters.required,
    })),
    llm: {
      configured: isOpenAIConfigured(),
      model: DEFAULT_MODEL,
      plannerPrompt: activePlannerPrompt().label,
      synthesisPrompt: activeSynthesisPrompt().label,
    },
    store,
    evals: {
      caseCount: DEFAULT_TEST_CASES.length,
      router: DEFAULT_TEST_CASES.filter((t) => t.mode === 'router').length,
      full: DEFAULT_TEST_CASES.filter((t) => t.mode === 'full').length,
    },
    promptIterationLog: promptIterationLog(),
  });
}
