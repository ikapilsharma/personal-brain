#!/usr/bin/env node
/**
 * Eval runner. [SPEC.md R-6.5]
 *
 *   npm run eval                 # router cases only (fast, no credentials needed)
 *   npm run eval -- --mode=full  # end-to-end, hits Gmail/Drive/OpenAI
 *   npm run eval -- --mode=all
 *   npm run eval -- --only=r4-crosssource-contract
 *
 * Requires the dev server to be running (`npm run dev`). Results are written to
 * evals/results.json as a submission artifact. Exit code is non-zero if any case failed or
 * errored, so this can gate CI.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const match = args.find((a) => a.startsWith(`--${name}=`));
  return match ? match.slice(name.length + 3) : fallback;
};

const baseUrl = (getArg('url', process.env.EVAL_BASE_URL || 'http://localhost:3000')).replace(/\/$/, '');
const mode = getArg('mode', 'router');
const only = getArg('only', '');

const url = new URL('/api/eval', baseUrl);
url.searchParams.set('mode', mode);
if (only) url.searchParams.set('only', only);

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

const badge = {
  passed: `${GREEN}PASS${RESET}`,
  failed: `${RED}FAIL${RESET}`,
  errored: `${RED}ERR ${RESET}`,
  skipped: `${YELLOW}SKIP${RESET}`,
};

console.log(`\nRunning evals — mode=${mode} against ${baseUrl}\n`);

let report;
try {
  const response = await fetch(url, { method: 'GET' });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status} ${body}`);
  }
  report = await response.json();
} catch (error) {
  console.error(
    `${RED}Could not reach ${url}${RESET}\n` +
      `${error.message}\n\n` +
      `Is the dev server running? Start it with:  npm run dev\n`,
  );
  process.exit(2);
}

for (const entry of report.logs) {
  console.log(`${badge[entry.status] ?? entry.status}  ${entry.id}  ${DIM}(${entry.latencyMs}ms)${RESET}`);
  console.log(`      ${DIM}${entry.description}${RESET}`);
  console.log(`      ${DIM}q: ${entry.query}${RESET}`);

  if (entry.skipReason) {
    console.log(`      ${YELLOW}skipped: ${entry.skipReason}${RESET}`);
  }

  if (entry.plan) {
    console.log(
      `      ${DIM}plan: ${entry.plan.queryType} via [${entry.plan.connectors.join(', ') || 'none'}] (${entry.plan.planner})${RESET}`,
    );
  }

  for (const check of entry.checks) {
    const mark = check.passed ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`;
    console.log(`      ${mark} ${check.name} ${DIM}— ${check.detail}${RESET}`);
  }

  if (entry.answer && entry.status !== 'passed') {
    console.log(`      ${DIM}answer: ${entry.answer.slice(0, 240).replace(/\n/g, ' ')}${RESET}`);
  }

  console.log('');
}

const summary =
  `${report.passed}/${report.total} passed` +
  (report.failed ? `, ${report.failed} failed` : '') +
  (report.errored ? `, ${report.errored} errored` : '') +
  (report.skipped ? `, ${report.skipped} skipped` : '');

console.log(`${report.failed + report.errored === 0 ? GREEN : RED}${summary}${RESET} in ${report.durationMs}ms`);
console.log(
  `${DIM}environment: openai=${report.environment.openai}, connectors=[${report.environment.connectors.join(', ') || 'none'}]${RESET}\n`,
);

const outPath = path.resolve('evals/results.json');
mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify({ ...report, ranAt: new Date().toISOString() }, null, 2)}\n`);
console.log(`${DIM}Full report written to ${outPath}${RESET}\n`);

process.exit(report.failed + report.errored > 0 ? 1 : 0);
