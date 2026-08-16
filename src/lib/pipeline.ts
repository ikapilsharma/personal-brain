/**
 * Shared retrieval pipeline: plan → execute → join → execute.
 * [SPEC.md §3.1] steps 1-3.
 *
 * Extracted so /api/ask and the eval harness run the *same* code path. If evals exercised a
 * reimplementation of this logic they would pass while the shipped endpoint regressed, which is
 * the failure mode an eval suite exists to prevent. [SPEC.md R-6.3]
 */

import { executeToolCalls } from '../connectors/registry';
import { groupByConnector, planFollowUp, planQuery } from './queryRouter';
import type { ConnectorName, EvidenceBundle, QueryPlan, ToolResult } from '../types';

export interface RetrievalOutcome {
  /** The plan as executed: connectors actually consulted, tier derived from them. */
  plan: QueryPlan;
  evidence: EvidenceBundle[];
  firstPass: ToolResult[];
  secondPass: ToolResult[];
  allResults: ToolResult[];
  connectorsUsed: ConnectorName[];
  followUpReasoning: string;
}

export interface RetrievalHooks {
  onPlan?: (plan: QueryPlan) => void;
  onPass?: (pass: 1 | 2, results: ToolResult[]) => void;
}

export async function retrieve(
  question: string,
  hooks: RetrievalHooks = {},
): Promise<RetrievalOutcome> {
  /* 1. Plan */
  const initialPlan = await planQuery(question);
  hooks.onPlan?.(initialPlan);

  /* 2. Execute pass 1 */
  const firstPass = await executeToolCalls(initialPlan.toolCalls);
  hooks.onPass?.(1, firstPass);

  /* 3. Join — dependent calls using identifiers pass 1 returned [SPEC.md R-4.2] */
  const followUp = await planFollowUp(question, firstPass);
  let secondPass: ToolResult[] = [];
  if (followUp.toolCalls.length > 0) {
    secondPass = await executeToolCalls(followUp.toolCalls);
    hooks.onPass?.(2, secondPass);
  }

  const allResults = [...firstPass, ...secondPass];
  const connectorsUsed = Array.from(new Set(allResults.map((r) => r.connector)));

  // Tier is *observed*, not claimed: it reflects the connectors that actually ran.
  const plan: QueryPlan = {
    ...initialPlan,
    connectors: connectorsUsed,
    toolCalls: [...initialPlan.toolCalls, ...followUp.toolCalls],
    queryType: connectorsUsed.length > 1 ? 'tier2' : 'tier1',
    reasoning: followUp.reasoning
      ? `${initialPlan.reasoning} Follow-up: ${followUp.reasoning}`
      : initialPlan.reasoning,
  };

  return {
    plan,
    evidence: groupByConnector(allResults),
    firstPass,
    secondPass,
    allResults,
    connectorsUsed,
    followUpReasoning: followUp.reasoning,
  };
}
