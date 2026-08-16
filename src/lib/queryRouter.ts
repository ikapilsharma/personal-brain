/**
 * Query router — the planning stage.
 * [SPEC.md R-4.1/R-4.2/R-4.3] Classifies tier, selects connectors, and emits concrete tool calls.
 * [SPEC.md §3.2] Two passes: pass 1 plans what is knowable from the question; pass 2 issues
 * dependent calls using identifiers that pass 1 actually returned.
 * [SPEC.md R-6.2] Deliberately separate from src/lib/openai.ts — planning and synthesis are
 * different contracts with different prompts, and are tested independently.
 */

import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type {
  ConnectorName,
  EvidenceBundle,
  PlannedToolCall,
  QueryPlan,
  ToolResult,
} from '../types';
import { allToolDefinitions, availableConnectors, availableToolDefinitions } from '../connectors/registry';
import { getOpenAI, isOpenAIConfigured, DEFAULT_MODEL, renderEvidence } from './openai';
import { activePlannerPrompt, FOLLOWUP_PROMPT } from './prompts';
import { errorMessage, log } from './logger';

/* ------------------------------------------------------------------ */
/* Tool catalogue helpers                                              */
/* ------------------------------------------------------------------ */

function connectorForTool(toolName: string): ConnectorName | null {
  return allToolDefinitions().find((t) => t.name === toolName)?.connector ?? null;
}

/** A compact catalogue the planner reads to know what it may call. */
function toolCatalogue(): string {
  const defs = availableToolDefinitions();
  if (defs.length === 0) return '(no connectors are configured)';
  return defs
    .map((tool) => {
      const params = Object.entries(tool.parameters.properties)
        .map(([key, schema]) => {
          const required = tool.parameters.required.includes(key) ? 'required' : 'optional';
          return `      - ${key} (${schema.type}, ${required}): ${schema.description}`;
        })
        .join('\n');
      return `  ${tool.name}\n    ${tool.description}\n    parameters:\n${params}`;
    })
    .join('\n\n');
}

/* ------------------------------------------------------------------ */
/* Function-calling contracts                                          */
/* ------------------------------------------------------------------ */

/**
 * `argsJson` is a JSON *string* rather than a nested object on purpose: each connector tool has a
 * different argument shape, and a single schema cannot express "object matching whichever tool you
 * named". Passing a string and validating it at the connector boundary keeps one plan schema while
 * still type-checking arguments where they are used.
 */
const PLAN_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'submit_plan',
    description: 'Submit the retrieval plan for this question.',
    parameters: {
      type: 'object',
      properties: {
        queryType: {
          type: 'string',
          enum: ['tier1', 'tier2'],
          description: 'tier1 if one connector suffices; tier2 if the answer requires joining sources.',
        },
        reasoning: {
          type: 'string',
          description: 'One or two sentences: why this tier and these tools.',
        },
        toolCalls: {
          type: 'array',
          description: 'Tool calls to execute in the first pass. May be empty if nothing is answerable.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'Exact tool name from the catalogue.' },
              argsJson: {
                type: 'string',
                description: 'Arguments as a JSON object string, e.g. {"query":"from:priya contract"}',
              },
              purpose: { type: 'string', description: 'What this call is meant to establish.' },
            },
            required: ['tool', 'argsJson', 'purpose'],
            additionalProperties: false,
          },
        },
      },
      required: ['queryType', 'reasoning', 'toolCalls'],
      additionalProperties: false,
    },
  },
};

const FOLLOWUP_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'submit_followup',
    description: 'Submit follow-up tool calls that depend on first-pass results.',
    parameters: {
      type: 'object',
      properties: {
        reasoning: { type: 'string', description: 'Why these follow-ups (or why none are needed).' },
        toolCalls: {
          type: 'array',
          description: 'Dependent calls. Empty array if no follow-up is warranted.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'Exact tool name from the catalogue.' },
              argsJson: { type: 'string', description: 'Arguments as a JSON object string.' },
              purpose: { type: 'string', description: 'What this call is meant to establish.' },
            },
            required: ['tool', 'argsJson', 'purpose'],
            additionalProperties: false,
          },
        },
      },
      required: ['reasoning', 'toolCalls'],
      additionalProperties: false,
    },
  },
};

interface RawToolCall {
  tool?: unknown;
  argsJson?: unknown;
  purpose?: unknown;
}

/** Validate model output into PlannedToolCalls, dropping anything malformed. */
function normaliseToolCalls(raw: unknown): PlannedToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: PlannedToolCall[] = [];

  for (const entry of raw as RawToolCall[]) {
    const toolName = typeof entry?.tool === 'string' ? entry.tool.trim() : '';
    const connector = connectorForTool(toolName);
    if (!connector) {
      log.warn('ROUTER', `dropping plan entry for unknown tool "${toolName}"`);
      continue;
    }

    let args: Record<string, unknown> = {};
    if (typeof entry.argsJson === 'string' && entry.argsJson.trim() !== '') {
      try {
        const parsed = JSON.parse(entry.argsJson);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        log.warn('ROUTER', `dropping plan entry for ${toolName}: argsJson was not valid JSON`);
        continue;
      }
    }

    out.push({
      connector,
      tool: toolName,
      args,
      purpose: typeof entry.purpose === 'string' ? entry.purpose : 'retrieve supporting evidence',
    });
  }

  return out;
}

function connectorsOf(calls: PlannedToolCall[]): ConnectorName[] {
  return Array.from(new Set(calls.map((c) => c.connector)));
}

/**
 * Group tool results into per-source evidence bundles, preserving first-seen source order.
 * Shared by the follow-up planner and the ask handler so both see identical evidence.
 */
export function groupByConnector(results: ToolResult[]): EvidenceBundle[] {
  const bundles = new Map<ConnectorName, EvidenceBundle>();
  for (const result of results) {
    let bundle = bundles.get(result.connector);
    if (!bundle) {
      bundle = { source: result.connector, calls: [] };
      bundles.set(result.connector, bundle);
    }
    bundle.calls.push(result);
  }
  return Array.from(bundles.values());
}

/* ------------------------------------------------------------------ */
/* Heuristic planner (offline fallback)  [SPEC.md R-4.3]               */
/* ------------------------------------------------------------------ */

const STOPWORDS = new Set([
  'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how', 'did', 'do', 'does',
  'is', 'are', 'was', 'were', 'be', 'been', 'the', 'a', 'an', 'and', 'or', 'but', 'to', 'from',
  'for', 'of', 'in', 'on', 'at', 'by', 'with', 'about', 'my', 'me', 'i', 'you', 'your', 'it',
  'this', 'that', 'these', 'those', 'have', 'has', 'had', 'ever', 'any', 'all', 'get', 'got',
  'show', 'find', 'list', 'tell', 'give', 'can', 'could', 'would', 'should', 'please', 'there',
  'their', 'them', 'they', 'he', 'she', 'his', 'her', 'we', 'us', 'our', 'so', 'if', 'then',
]);

/** Pull the content-bearing words out of a question, preserving quoted phrases. */
export function extractKeywords(question: string, limit = 4): string[] {
  const quoted = Array.from(question.matchAll(/"([^"]+)"|'([^']+)'/g))
    .map((m) => (m[1] || m[2] || '').trim())
    .filter(Boolean);

  const remainder = question.replace(/"[^"]+"|'[^']+'/g, ' ');
  const words = remainder
    .toLowerCase()
    .replace(/[^a-z0-9@.\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));

  return Array.from(new Set([...quoted, ...words])).slice(0, limit);
}

const EMAIL_SIGNALS =
  /\b(email|emails|e-mail|mail|inbox|gmail|thread|reply|replied|sent|send|message|messages|unread|attachment|correspondence)\b/i;
const DOC_SIGNALS =
  /\b(file|files|doc|docs|document|documents|drive|pdf|pdfs|spreadsheet|sheet|slide|slides|deck|folder|draft|contract|resume|cv|note|notes|submission|take-home|takehome|proposal|invoice|report|portfolio)\b/i;
const JOIN_SIGNALS =
  /\b(and|did|reply|replied|respond|responded|send|sent|share|shared|submit|submitted|status|both|compare|between|attach|attached|applied|application|applications|follow up|followed up)\b/i;

/**
 * Deterministic planner used when OPENAI_API_KEY is absent and as the fallback when the LLM
 * planner errors. Keyword-driven, so it is weaker than the model at query translation — but it
 * keeps the app functional and gives the eval suite a network-free path for router assertions.
 */
export function heuristicPlan(question: string): QueryPlan {
  const keywords = extractKeywords(question);
  const query = keywords.join(' ') || question.slice(0, 60);

  const wantsEmail = EMAIL_SIGNALS.test(question);
  const wantsDocs = DOC_SIGNALS.test(question);
  const joins = JOIN_SIGNALS.test(question);

  /*
   * Tier 2 whenever a join is plausible:
   *   - both worlds named           → obviously cross-source
   *   - one world named + join verb → the verb implies correlating it with the other
   *   - neither world named + join verb → ambiguous, so fan out rather than guess
   *
   * That last branch is the important one. "What jobs have I applied to, and did I submit the
   * take-home?" names neither "email" nor "file", but is unambiguously cross-source. Defaulting
   * such questions to Gmail alone silently downgrades them to Tier 1 and guarantees an incomplete
   * answer — searching both costs one extra API call and cannot make the answer worse.
   */
  const tier2 = (wantsEmail && wantsDocs) || joins;

  const toolCalls: PlannedToolCall[] = [];
  const useGmail = tier2 || wantsEmail || !wantsDocs;
  const useDrive = tier2 || wantsDocs;

  if (useGmail) {
    toolCalls.push({
      connector: 'gmail',
      tool: 'gmail_search',
      args: { query, maxResults: 10 },
      purpose: 'Find emails matching the question keywords.',
    });
  }
  if (useDrive) {
    toolCalls.push({
      connector: 'drive',
      tool: 'drive_search',
      args: { query, maxResults: 10 },
      purpose: 'Find Drive files matching the question keywords.',
    });
  }

  const connectors = connectorsOf(toolCalls);
  const queryType: QueryPlan['queryType'] = connectors.length > 1 ? 'tier2' : 'tier1';

  return {
    queryType,
    connectors,
    toolCalls,
    reasoning:
      queryType === 'tier2'
        ? `The question references both correspondence and documents (${keywords.join(', ')}), so Gmail and Drive are both searched and their results correlated.`
        : `The question targets ${connectors[0] ?? 'gmail'} only, so a single-source lookup is sufficient.`,
    planner: 'heuristic',
  };
}

/* ------------------------------------------------------------------ */
/* LLM planner — pass 1  [SPEC.md R-4.3]                               */
/* ------------------------------------------------------------------ */

export async function planQuery(question: string): Promise<QueryPlan> {
  const configured = availableConnectors();

  if (configured.length === 0) {
    return {
      queryType: 'tier1',
      connectors: [],
      toolCalls: [],
      reasoning: 'No connectors are configured, so no retrieval is possible.',
      planner: 'heuristic',
    };
  }

  if (!isOpenAIConfigured()) {
    log.warn('ROUTER', 'OPENAI_API_KEY absent — falling back to heuristic planner');
    return heuristicPlan(question);
  }

  const prompt = activePlannerPrompt();

  try {
    const completion = await getOpenAI().chat.completions.create({
      model: DEFAULT_MODEL,
      temperature: 0,
      messages: [
        { role: 'system', content: prompt.system },
        {
          role: 'user',
          content: [
            `Today's date: ${new Date().toISOString().slice(0, 10)}`,
            `Configured connectors: ${configured.join(', ')}`,
            '',
            'AVAILABLE TOOLS',
            toolCatalogue(),
            '',
            `User question: ${question}`,
          ].join('\n'),
        },
      ],
      tools: [PLAN_TOOL],
      tool_choice: { type: 'function', function: { name: 'submit_plan' } },
    });

    const call = completion.choices[0]?.message?.tool_calls?.[0];
    if (!call) throw new Error('planner returned no tool call');

    const parsed = JSON.parse(call.function.arguments) as {
      queryType?: string;
      reasoning?: string;
      toolCalls?: unknown;
    };

    const toolCalls = normaliseToolCalls(parsed.toolCalls);
    const connectors = connectorsOf(toolCalls);

    // The declared tier is the planner's *intent*. It is kept even when pass 1 touches only one
    // connector, because the second connector often enters via the follow-up pass (find the file,
    // then search email for it). The ask handler recomputes the final tier from the connectors
    // actually consulted, so what the UI reports is observed rather than claimed. [SPEC.md R-4.2]
    const declared: QueryPlan['queryType'] = parsed.queryType === 'tier2' ? 'tier2' : 'tier1';

    const plan: QueryPlan = {
      queryType: connectors.length > 1 ? 'tier2' : declared,
      connectors,
      toolCalls,
      reasoning: parsed.reasoning?.trim() || 'No rationale supplied by the planner.',
      planner: 'llm',
    };

    log.info(
      'ROUTER',
      `${plan.queryType} via [${plan.connectors.join(', ') || 'none'}] — ${plan.toolCalls.length} call(s)`,
    );
    return plan;
  } catch (error) {
    log.warn('ROUTER', `LLM planner failed, using heuristic: ${errorMessage(error)}`);
    return heuristicPlan(question);
  }
}

/* ------------------------------------------------------------------ */
/* LLM planner — pass 2, dependent join  [SPEC.md §3.2]                */
/* ------------------------------------------------------------------ */

/** Identity of a call, for de-duplicating pass 2 against pass 1. */
function callKey(call: PlannedToolCall): string {
  return `${call.tool}:${JSON.stringify(call.args)}`;
}

/**
 * Plan follow-up calls whose arguments come from first-pass results.
 *
 * This is the hop that turns two parallel lookups into a genuine cross-source join: the filename
 * Drive returned becomes the Gmail `filename:` query; the threadId Gmail returned becomes the
 * getThread call that reveals whether someone replied. [SPEC.md R-4.2]
 */
export async function planFollowUp(
  question: string,
  firstPass: ToolResult[],
): Promise<{ toolCalls: PlannedToolCall[]; reasoning: string }> {
  const productive = firstPass.filter((r) => r.ok && r.itemCount > 0);
  if (productive.length === 0 || !isOpenAIConfigured()) {
    return { toolCalls: [], reasoning: 'No first-pass results to build on.' };
  }

  const seen = new Set(firstPass.map(callKey));

  try {
    const completion = await getOpenAI().chat.completions.create({
      model: DEFAULT_MODEL,
      temperature: 0,
      messages: [
        { role: 'system', content: FOLLOWUP_PROMPT },
        {
          role: 'user',
          content: [
            `User question: ${question}`,
            '',
            'AVAILABLE TOOLS',
            toolCatalogue(),
            '',
            'FIRST-PASS RESULTS',
            renderEvidence(groupByConnector(productive)),
          ].join('\n'),
        },
      ],
      tools: [FOLLOWUP_TOOL],
      tool_choice: { type: 'function', function: { name: 'submit_followup' } },
    });

    const call = completion.choices[0]?.message?.tool_calls?.[0];
    if (!call) return { toolCalls: [], reasoning: 'No follow-up produced.' };

    const parsed = JSON.parse(call.function.arguments) as { reasoning?: string; toolCalls?: unknown };
    const followUps = normaliseToolCalls(parsed.toolCalls).filter((c) => !seen.has(callKey(c)));

    log.info('ROUTER', `follow-up pass -> ${followUps.length} dependent call(s)`);
    return {
      toolCalls: followUps.slice(0, 6),
      reasoning: parsed.reasoning?.trim() || '',
    };
  } catch (error) {
    log.warn('ROUTER', `follow-up planning failed: ${errorMessage(error)}`);
    return { toolCalls: [], reasoning: '' };
  }
}
