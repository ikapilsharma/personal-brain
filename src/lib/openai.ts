/**
 * OpenAI reasoning layer.
 * [SPEC.md R-5.*] Grounded synthesis over retrieved evidence only.
 * [SPEC.md R-3.2] Streamed token-by-token to the UI.
 * [SPEC.md R-6.2] Kept separate from the planner: this module only synthesises.
 */

import OpenAI from 'openai';
import type { EvidenceBundle, QueryPlan, SourceContext, ToolResult } from '../types';
import { activeSynthesisPrompt } from './prompts';
import { errorMessage, log } from './logger';

export const DEFAULT_MODEL = process.env.OPENAI_MODEL?.trim() || 'gpt-4o';
const MAX_TOKENS = 1024;

let client: OpenAI | null = null;

export function isOpenAIConfigured(): boolean {
  return !!process.env.OPENAI_API_KEY?.trim();
}

export function getOpenAI(): OpenAI {
  if (!isOpenAIConfigured()) {
    throw new Error('OPENAI_API_KEY is not set. Add it to .env.local and restart the dev server.');
  }
  if (!client) {
    client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY as string });
  }
  return client;
}

/* ------------------------------------------------------------------ */
/* Evidence rendering                                                  */
/* ------------------------------------------------------------------ */

/**
 * Render retrieved records as readable text rather than raw JSON.
 *
 * Two reasons this is not `JSON.stringify`: models parrot the shape of their input, and JSON input
 * measurably increases the chance of JSON-flavoured output leaking into a conversational answer
 * ([SPEC.md R-3.3]); and field names like `threadId` invite the model to quote identifiers at the
 * user. Known shapes get a hand-written rendering; anything unrecognised falls back to JSON.
 */
function renderCall(call: ToolResult): string {
  const head = `▸ ${call.tool}(${JSON.stringify(call.args)}) — ${call.purpose}`;

  if (!call.ok) {
    return `${head}\n  UNAVAILABLE: ${call.error}`;
  }

  const data = call.data;

  if (Array.isArray(data)) {
    if (data.length === 0) return `${head}\n  No matching records found.`;
    return `${head}\n${data.map((item, i) => `  [${i + 1}] ${renderItem(item)}`).join('\n')}`;
  }

  if (data && typeof data === 'object') {
    return `${head}\n  ${renderItem(data)}`;
  }

  return `${head}\n  ${String(data)}`;
}

function renderItem(item: unknown): string {
  if (!item || typeof item !== 'object') return String(item);
  const r = item as Record<string, any>;

  // Gmail message summary
  if (r.threadId !== undefined && r.snippet !== undefined) {
    const parts = [
      `Email — subject: "${r.subject}"`,
      `from: ${r.from}`,
      `to: ${r.to}`,
      `date: ${r.date}`,
      `threadId: ${r.threadId}`,
      `messageId: ${r.id}`,
    ];
    if (r.attachmentNames?.length) parts.push(`attachments: ${r.attachmentNames.join(', ')}`);
    parts.push(`snippet: ${r.snippet}`);
    return parts.join('; ');
  }

  // Gmail thread
  if (Array.isArray(r.messages) && r.messageCount !== undefined) {
    const lines = r.messages.map(
      (m: any, i: number) =>
        `    (${i + 1}) ${m.from} → ${m.to} on ${m.date}\n        ${String(m.body).replace(/\n/g, '\n        ')}`,
    );
    return `Thread "${r.subject}" with ${r.messageCount} message(s):\n${lines.join('\n')}`;
  }

  // Gmail attachment
  if (r.attachmentId !== undefined) {
    return `Attachment — ${r.filename} (${r.mimeType}, ${r.size} bytes) on message ${r.messageId}`;
  }

  // Drive file
  if (r.webViewLink !== undefined || r.mimeType?.startsWith?.('application/vnd.google-apps')) {
    const parts = [
      `Drive file — name: "${r.name}"`,
      `type: ${r.mimeType}`,
      `modified: ${r.modifiedTime}`,
      `created: ${r.createdTime}`,
      `fileId: ${r.id}`,
    ];
    if (r.owners?.length) parts.push(`owners: ${r.owners.join(', ')}`);
    if (r.link || r.webViewLink) parts.push(`link: ${r.webViewLink || r.link}`);
    if (r.contentAvailable) parts.push(`contents:\n        ${String(r.content).replace(/\n/g, '\n        ')}`);
    else if (r.contentNote) parts.push(`contents: (${r.contentNote})`);
    return parts.join('; ');
  }

  // Slack message
  if (r.ts !== undefined && r.text !== undefined) {
    return `Slack message — ${r.userName} in ${r.channelName}: "${r.text}"${
      r.replyCount ? ` (${r.replyCount} replies)` : ''
    }`;
  }

  return JSON.stringify(r);
}

export function renderEvidence(bundles: EvidenceBundle[]): string {
  if (bundles.length === 0) return 'No sources were consulted.';
  return bundles
    .map((bundle) => {
      const header = `=== SOURCE: ${bundle.source.toUpperCase()} ===`;
      const body = bundle.calls.map(renderCall).join('\n');
      return `${header}\n${body}`;
    })
    .join('\n\n');
}

/** Hard cap so a huge thread cannot blow the context window. */
function capEvidence(text: string, maxChars = 60_000): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n\n[evidence truncated at ${maxChars} characters]`
    : text;
}

function buildUserMessage(question: string, plan: QueryPlan, bundles: EvidenceBundle[]): string {
  const today = new Date().toISOString().slice(0, 10);
  return [
    `Today's date: ${today}`,
    `Question: ${question}`,
    '',
    `Routing decision: ${plan.queryType} using ${plan.connectors.join(' + ') || 'no connectors'}.`,
    `Router rationale: ${plan.reasoning}`,
    '',
    'EVIDENCE',
    capEvidence(renderEvidence(bundles)),
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* Streaming synthesis [SPEC.md R-3.2, R-5.*]                          */
/* ------------------------------------------------------------------ */

export async function* streamAnswer(
  question: string,
  plan: QueryPlan,
  bundles: EvidenceBundle[],
): AsyncGenerator<string, void, unknown> {
  const prompt = activeSynthesisPrompt();
  log.info('REASON', `synthesising with ${prompt.label} on ${DEFAULT_MODEL}`);

  const stream = await getOpenAI().chat.completions.create({
    model: DEFAULT_MODEL,
    stream: true,
    max_tokens: MAX_TOKENS,
    temperature: 0.2,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: buildUserMessage(question, plan, bundles) },
    ],
  });

  for await (const part of stream) {
    const delta = part.choices[0]?.delta?.content;
    if (delta) yield delta;
  }
}

/**
 * Non-streaming synthesis. Used by the eval harness, which needs the whole answer before it can
 * assert on it. Shares the exact prompt path as the streaming version so evals test what ships.
 */
export async function answer(
  question: string,
  plan: QueryPlan,
  bundles: EvidenceBundle[],
): Promise<string> {
  let out = '';
  for await (const chunk of streamAnswer(question, plan, bundles)) out += chunk;
  return out;
}

/**
 * Signature from the assignment spec, retained as a thin adapter over the evidence-bundle path
 * so the documented `reason(question, sources)` entry point still exists.
 */
export async function reason(question: string, sources: SourceContext[]): Promise<string> {
  const bundles: EvidenceBundle[] = sources.map((s) => ({
    source: s.source as EvidenceBundle['source'],
    calls: [
      {
        connector: s.source as EvidenceBundle['source'],
        tool: `${s.source}_search`,
        args: { query: question },
        purpose: 'direct lookup',
        ok: true,
        data: s.data,
        itemCount: Array.isArray(s.data) ? s.data.length : 1,
        latencyMs: 0,
      },
    ],
  }));

  const plan: QueryPlan = {
    queryType: bundles.length > 1 ? 'tier2' : 'tier1',
    connectors: bundles.map((b) => b.source),
    toolCalls: [],
    reasoning: 'Direct reason() invocation with pre-fetched sources.',
    planner: 'heuristic',
  };

  try {
    return await answer(question, plan, bundles);
  } catch (error) {
    log.error('REASON', 'synthesis failed', errorMessage(error));
    throw error;
  }
}
