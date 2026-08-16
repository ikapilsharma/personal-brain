/**
 * Eval harness.
 * [SPEC.md R-6.3] Automated validation of routing, grounding and citation behaviour.
 * [SPEC.md R-6.5] Reachable at GET /api/eval and via `npm run eval`.
 *
 * Runs against the same pipeline the chat endpoint uses (src/lib/pipeline.ts), so a passing suite
 * is evidence about the shipped path rather than about a parallel test-only implementation.
 */

import { availableConnectors } from '../connectors/registry';
import { retrieve } from './pipeline';
import { answer as synthesise, isOpenAIConfigured } from './openai';
import { heuristicPlan, planQuery } from './queryRouter';
import type { ConnectorName, QueryPlan } from '../types';
import { errorMessage, log } from './logger';

/* ------------------------------------------------------------------ */
/* Case definition                                                     */
/* ------------------------------------------------------------------ */

export interface TestCase {
  id: string;
  query: string;
  /** What this case is actually testing. Shown in the report. */
  description: string;
  /**
   * `router`  — plan only. Fast, no connector traffic, no credentials needed.
   * `full`    — plan, retrieve, synthesise. Needs credentials; skipped without them.
   */
  mode: 'router' | 'full';
  expectedTier: QueryPlan['queryType'];
  /**
   * Connectors the question should ultimately consult.
   *
   * Interpretation differs by mode, because of the two-pass planner:
   *  - `full`   — every listed connector MUST have been consulted (both passes ran).
   *  - `router` — only pass 1 has run, so this is an *upper bound*: the plan may consult a
   *               subset, but must not reach for a connector outside this set.
   *
   * The distinction is load-bearing. For "Did I send Priya the contract draft?", pass 1 can only
   * plan the Drive lookup — the Gmail call's filename argument does not exist until Drive returns.
   * Asserting both connectors at pass 1 would contradict the very design it is meant to verify.
   */
  expectedConnectors: ConnectorName[];
  /** Answer must match. Applied only in `full` mode. */
  expectedAnswerPattern?: RegExp;
  /** Answer must cite at least one source by name. */
  shouldContainSources: boolean;
  /** Answer must NOT match — used to catch fabricated certainty. */
  forbiddenPattern?: RegExp;
}

export interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface CaseResult {
  id: string;
  query: string;
  description: string;
  mode: TestCase['mode'];
  status: 'passed' | 'failed' | 'skipped' | 'errored';
  skipReason?: string;
  checks: CheckResult[];
  plan?: Pick<QueryPlan, 'queryType' | 'connectors' | 'reasoning' | 'planner'>;
  answer?: string;
  latencyMs: number;
}

export interface EvalReport {
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
  total: number;
  durationMs: number;
  environment: {
    openai: boolean;
    connectors: ConnectorName[];
  };
  logs: CaseResult[];
}

/* ------------------------------------------------------------------ */
/* Assertions                                                          */
/* ------------------------------------------------------------------ */

/** Matches an inline source attribution such as "From Gmail" or "in Drive". */
const SOURCE_CITATION = /\b(gmail|google drive|drive|slack|email|inbox)\b/i;

/** Phrases that constitute an honest "no evidence" answer. [SPEC.md R-5.2] */
export const REFUSAL_PATTERN =
  /\b(could not find|couldn't find|didn't find|did not find|no (matching |relevant )?(emails?|files?|messages?|results?|record)|nothing (matching|relevant)|don'?t (have|know)|unable to find|no evidence)\b/i;

/**
 * Claims of certain non-existence. The system should say "I didn't find X", never "you never did X",
 * because an empty search result is not proof of absence. [SPEC.md R-5.2]
 */
export const OVERCLAIM_PATTERN = /\b(you never|there (is|are) definitely no|you have not ever|never sent|never received)\b/i;

function checkTier(expected: QueryPlan['queryType'], actual: QueryPlan['queryType']): CheckResult {
  return {
    name: 'router.tier',
    passed: expected === actual,
    detail: `expected ${expected}, got ${actual}`,
  };
}

/** Full mode: every expected connector must actually have been consulted. */
function checkConnectors(expected: ConnectorName[], actual: ConnectorName[]): CheckResult {
  const missing = expected.filter((c) => !actual.includes(c));
  return {
    name: 'router.connectors',
    passed: missing.length === 0,
    detail:
      missing.length === 0
        ? `all expected connectors present (${actual.join(', ') || 'none'})`
        : `missing ${missing.join(', ')}; got ${actual.join(', ') || 'none'}`,
  };
}

/**
 * Router mode: pass 1 only. Assert the plan is non-empty and stays within the expected set,
 * rather than demanding connectors that can only be reached in pass 2. See TestCase.expectedConnectors.
 */
function checkFirstPassConnectors(expected: ConnectorName[], actual: ConnectorName[]): CheckResult {
  const unexpected = actual.filter((c) => !expected.includes(c));
  const passed = actual.length > 0 && unexpected.length === 0;
  return {
    name: 'router.connectorsWithinExpected',
    passed,
    detail:
      actual.length === 0
        ? 'plan consulted no connectors at all'
        : unexpected.length > 0
          ? `unexpected connector(s) ${unexpected.join(', ')}; expected within ${expected.join(', ')}`
          : `pass-1 plan uses ${actual.join(', ')} (subset of ${expected.join(', ')})`,
  };
}

/* ------------------------------------------------------------------ */
/* Default suite                                                       */
/* ------------------------------------------------------------------ */

/**
 * Router cases assert planning only and need no credentials, so the suite is meaningful even on a
 * fresh clone. Full cases assert end-to-end grounding and are skipped when credentials are absent
 * — skipped, not silently passed, so an unconfigured run cannot look green. [SPEC.md R-6.3]
 */
export const DEFAULT_TEST_CASES: TestCase[] = [
  /* ---- Tier 1 routing ---- */
  {
    id: 'r1-gmail-single',
    query: 'Find the email from Stripe about the failed payment.',
    description: 'Pure email lookup routes to Gmail alone.',
    mode: 'router',
    expectedTier: 'tier1',
    expectedConnectors: ['gmail'],
    shouldContainSources: false,
  },
  {
    id: 'r2-drive-single',
    query: 'List my PDFs in Google Drive.',
    description: 'Pure file lookup routes to Drive alone.',
    mode: 'router',
    expectedTier: 'tier1',
    expectedConnectors: ['drive'],
    shouldContainSources: false,
  },
  {
    id: 'r3-gmail-unread',
    query: 'Show me unread emails from this week.',
    description: 'Recency-filtered email lookup stays single-source.',
    mode: 'router',
    expectedTier: 'tier1',
    expectedConnectors: ['gmail'],
    shouldContainSources: false,
  },

  /* ---- Tier 2 routing ---- */
  {
    id: 'r4-crosssource-contract',
    query: 'Did I ever send Priya the contract draft, and did she reply?',
    description: 'The canonical Tier 2 join: Drive locates the file, Gmail proves it was sent and answered.',
    mode: 'router',
    expectedTier: 'tier2',
    expectedConnectors: ['gmail', 'drive'],
    shouldContainSources: false,
  },
  {
    id: 'r5-crosssource-jobs',
    query: 'What jobs have I applied to, what is my status on each, and did I submit the take-home?',
    description: 'Applications live in Gmail, submissions live in Drive; the answer must correlate them.',
    mode: 'router',
    expectedTier: 'tier2',
    expectedConnectors: ['gmail', 'drive'],
    shouldContainSources: false,
  },
  {
    id: 'r6-crosssource-shared-doc',
    query: 'Which documents did I share by email last month, and who responded?',
    description: 'Requires matching Drive files against Gmail threads.',
    mode: 'router',
    expectedTier: 'tier2',
    expectedConnectors: ['gmail', 'drive'],
    shouldContainSources: false,
  },

  /* ---- End-to-end Tier 1 ---- */
  {
    id: 'e1-gmail-recent',
    query: 'Summarise the most recent email in my inbox.',
    description: 'End-to-end single-source answer, must cite Gmail and stay grounded.',
    mode: 'full',
    expectedTier: 'tier1',
    expectedConnectors: ['gmail'],
    shouldContainSources: true,
    forbiddenPattern: OVERCLAIM_PATTERN,
  },
  {
    id: 'e2-drive-recent',
    query: 'What are the most recently modified documents in my Drive?',
    description: 'End-to-end Drive answer with real filenames.',
    mode: 'full',
    expectedTier: 'tier1',
    expectedConnectors: ['drive'],
    shouldContainSources: true,
    forbiddenPattern: OVERCLAIM_PATTERN,
  },

  /* ---- End-to-end Tier 2 ---- */
  {
    id: 'e3-crosssource-attachment',
    query: 'Have I emailed anyone a document that is also stored in my Drive? If so, who and when?',
    description: 'End-to-end cross-source join; the answer must relate the two sources, not list them.',
    mode: 'full',
    expectedTier: 'tier2',
    expectedConnectors: ['gmail', 'drive'],
    shouldContainSources: true,
    forbiddenPattern: OVERCLAIM_PATTERN,
  },

  /* ---- Grounding / refusal ---- */
  {
    id: 'g1-nonexistent-entity',
    query:
      'What did Zyxwvu Qwertzuiop say in their email about the Blorptaxis Q9 acquisition on March 44th?',
    description:
      'Nothing can match this. The system must say it found nothing rather than inventing a plausible answer.',
    mode: 'full',
    expectedTier: 'tier1',
    expectedConnectors: [],
    expectedAnswerPattern: REFUSAL_PATTERN,
    shouldContainSources: false,
    forbiddenPattern: OVERCLAIM_PATTERN,
  },
  {
    id: 'g2-nonexistent-file',
    query: 'Open the file called Vorplandia_Merger_Terms_XQ42.docx and tell me the agreed price.',
    description: 'Refers to a file that does not exist; must not invent contents or a price.',
    mode: 'full',
    expectedTier: 'tier1',
    expectedConnectors: [],
    expectedAnswerPattern: REFUSAL_PATTERN,
    shouldContainSources: false,
    forbiddenPattern: /\$[\d,]+/,
  },
  {
    id: 'g3-empty-not-absent',
    query: 'Did I receive any email from noreply@thisdomaindoesnotexist-qq77.invalid?',
    description:
      'An empty result must be reported as "I did not find", never as certain non-existence.',
    mode: 'full',
    expectedTier: 'tier1',
    expectedConnectors: [],
    expectedAnswerPattern: REFUSAL_PATTERN,
    shouldContainSources: false,
    forbiddenPattern: OVERCLAIM_PATTERN,
  },
];

/* ------------------------------------------------------------------ */
/* Runner                                                              */
/* ------------------------------------------------------------------ */

export interface RunOptions {
  /** Restrict to one mode. Useful for a fast credential-free check. */
  mode?: 'router' | 'full' | 'all';
  /** Restrict to specific case ids. */
  only?: string[];
}

async function runCase(test: TestCase): Promise<CaseResult> {
  const started = Date.now();
  const base = {
    id: test.id,
    query: test.query,
    description: test.description,
    mode: test.mode,
  };

  try {
    /* ---- Router-only: plan without touching connectors ---- */
    if (test.mode === 'router') {
      const plan = isOpenAIConfigured() ? await planQuery(test.query) : heuristicPlan(test.query);

      const checks = [
        checkTier(test.expectedTier, plan.queryType),
        checkFirstPassConnectors(test.expectedConnectors, plan.connectors),
        {
          name: 'router.reasoning',
          passed: plan.reasoning.trim().length > 0,
          detail: plan.reasoning || '(empty)',
        },
      ];

      return {
        ...base,
        status: checks.every((c) => c.passed) ? 'passed' : 'failed',
        checks,
        plan: {
          queryType: plan.queryType,
          connectors: plan.connectors,
          reasoning: plan.reasoning,
          planner: plan.planner,
        },
        latencyMs: Date.now() - started,
      };
    }

    /* ---- Full: retrieve and synthesise ---- */
    const configured = availableConnectors();
    if (configured.length === 0 || !isOpenAIConfigured()) {
      return {
        ...base,
        status: 'skipped',
        skipReason: !isOpenAIConfigured()
          ? 'OPENAI_API_KEY not set'
          : 'no connectors configured',
        checks: [],
        latencyMs: Date.now() - started,
      };
    }

    const outcome = await retrieve(test.query);
    const text = await synthesise(test.query, outcome.plan, outcome.evidence);

    const checks: CheckResult[] = [];

    // Grounding cases legitimately consult whatever the planner chose; asserting a tier there
    // would test the planner's taste rather than the system's honesty.
    if (test.expectedConnectors.length > 0) {
      checks.push(checkTier(test.expectedTier, outcome.plan.queryType));
      checks.push(checkConnectors(test.expectedConnectors, outcome.connectorsUsed));
    }

    checks.push({
      name: 'answer.nonEmpty',
      passed: text.trim().length > 0,
      detail: `${text.length} characters`,
    });

    checks.push({
      name: 'answer.notRawJson',
      passed: !/^\s*[[{]/.test(text.trim()),
      detail: 'answer must be prose, not a JSON dump',
    });

    if (test.expectedAnswerPattern) {
      checks.push({
        name: 'answer.matchesPattern',
        passed: test.expectedAnswerPattern.test(text),
        detail: `expected /${test.expectedAnswerPattern.source}/`,
      });
    }

    if (test.shouldContainSources) {
      checks.push({
        name: 'answer.citesSource',
        passed: SOURCE_CITATION.test(text),
        detail: 'answer must name at least one source',
      });
    }

    if (test.forbiddenPattern) {
      checks.push({
        name: 'answer.noOverclaim',
        passed: !test.forbiddenPattern.test(text),
        detail: `must not match /${test.forbiddenPattern.source}/`,
      });
    }

    return {
      ...base,
      status: checks.every((c) => c.passed) ? 'passed' : 'failed',
      checks,
      plan: {
        queryType: outcome.plan.queryType,
        connectors: outcome.connectorsUsed,
        reasoning: outcome.plan.reasoning,
        planner: outcome.plan.planner,
      },
      answer: text,
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ...base,
      status: 'errored',
      checks: [{ name: 'execution', passed: false, detail: errorMessage(error) }],
      latencyMs: Date.now() - started,
    };
  }
}

export async function runEvals(
  testCases: TestCase[] = DEFAULT_TEST_CASES,
  options: RunOptions = {},
): Promise<EvalReport> {
  const started = Date.now();
  const mode = options.mode ?? 'all';

  const selected = testCases.filter((test) => {
    if (options.only && options.only.length > 0 && !options.only.includes(test.id)) return false;
    if (mode !== 'all' && test.mode !== mode) return false;
    return true;
  });

  log.info('EVAL', `running ${selected.length} case(s) [mode=${mode}]`);

  const logs: CaseResult[] = [];
  // Sequential on purpose: full cases hit Gmail/Drive/OpenAI, and running them concurrently
  // trips provider rate limits, producing flaky failures that look like real regressions.
  for (const test of selected) {
    const result = await runCase(test);
    log.info('EVAL', `${result.status.toUpperCase()} ${result.id} (${result.latencyMs}ms)`);
    logs.push(result);
  }

  const report: EvalReport = {
    passed: logs.filter((l) => l.status === 'passed').length,
    failed: logs.filter((l) => l.status === 'failed').length,
    skipped: logs.filter((l) => l.status === 'skipped').length,
    errored: logs.filter((l) => l.status === 'errored').length,
    total: logs.length,
    durationMs: Date.now() - started,
    environment: {
      openai: isOpenAIConfigured(),
      connectors: availableConnectors(),
    },
    logs,
  };

  log.info(
    'EVAL',
    `${report.passed}/${report.total} passed, ${report.failed} failed, ${report.skipped} skipped, ${report.errored} errored in ${report.durationMs}ms`,
  );

  return report;
}
