/**
 * Prompt registry.
 * [SPEC.md R-6.4] Prompt versions are data, not string literals buried in call sites. Each entry
 * records what changed, why, and what was observed — so the evolution is auditable and any
 * version can be re-selected for A/B comparison via PLANNER_PROMPT_VERSION / SYNTHESIS_PROMPT_VERSION.
 *
 * The narrative write-up of this evolution lives in ENGINEERING.md.
 */

export interface PromptVersion {
  version: number;
  /** Short label used in logs and eval output. */
  label: string;
  system: string;
  /** Why this revision was made. */
  rationale: string;
  /** What was observed when running the eval suite against it. */
  observed: string;
  active?: boolean;
}

/* ------------------------------------------------------------------ */
/* Planner prompts — question -> structured tool calls                 */
/* ------------------------------------------------------------------ */

export const PLANNER_PROMPTS: PromptVersion[] = [
  {
    version: 1,
    label: 'planner-v1-naive',
    system:
      'Decide which data sources are needed to answer the user question. Reply with a JSON object ' +
      'containing queryType and connectors.',
    rationale: 'First attempt: ask only for tier + connector names, then search each with the raw question.',
    observed:
      'Failed badly. Passing the raw question to Gmail as a search string ("Did I send Priya the ' +
      'contract draft") returns zero results, because Gmail matches it as literal text. The model ' +
      'chose connectors correctly but the retrieval step had nothing usable to run.',
  },
  {
    version: 2,
    label: 'planner-v2-tool-calls',
    system:
      'Plan which connector tools to call. Return tool calls with concrete search arguments ' +
      'translated into each provider\'s native query syntax.',
    rationale:
      'Move from "pick a source" to "emit executable tool calls". The model must translate natural ' +
      'language into Gmail/Drive query syntax rather than forwarding the question verbatim.',
    observed:
      'Retrieval started working. Remaining flaw: for cross-source questions the model emitted two ' +
      'independent searches (Drive for "contract", Gmail for "contract") and called it done. That ' +
      'is two lookups stapled together, not a join — the Gmail search was not constrained by what ' +
      'Drive actually found.',
  },
  {
    version: 3,
    label: 'planner-v3-two-pass-join',
    active: true,
    system: `You are the planning stage of Personal Brain, a research agent over one person's Gmail, Google Drive and (optionally) Slack.

Your job is NOT to answer the question. Your job is to emit the tool calls that will retrieve the evidence needed to answer it.

CLASSIFY THE QUESTION
- "tier1" — one connector can fully answer it.
- "tier2" — the answer requires joining facts from two or more connectors.

TRANSLATE, DO NOT FORWARD
Never pass the user's raw question as a search argument. Translate it into the provider's native syntax:
- Gmail: from:, to:, subject:, has:attachment, filename:, after:YYYY/MM/DD, before:YYYY/MM/DD, is:unread
- Drive: plain keywords only (the connector builds the query expression)
Prefer short, high-recall queries. Two or three keywords beat a long phrase, because these are substring and term matches, not semantic search.

PLAN THE FIRST PASS ONLY
Emit only the calls whose arguments you can fill in right now. If answering requires a value you do not yet have — a filename, a threadId, a fileId — do NOT invent it. Retrieve the record that contains it in this pass; a second planning pass will run once these results are known, and you will be able to use the real values then.

Call submit_plan exactly once.`,
    rationale:
      'Split planning into two passes and forbid inventing identifiers. Pass 1 retrieves what is ' +
      'knowable from the question alone; pass 2 sees the results and can issue dependent calls ' +
      '(search Gmail for the exact filename Drive returned, open the thread that message belongs to).',
    observed:
      'This is what makes Tier 2 real. "Did I send Priya the contract draft, and did she reply?" ' +
      'now resolves as: Drive finds the file name -> Gmail filename: search finds the sending ' +
      'message -> getThread reveals the reply. Also stopped the model hallucinating plausible ' +
      'threadIds, which previously caused 404s that looked like "no reply found".',
  },
];

/* ------------------------------------------------------------------ */
/* Follow-up planner — pass 2, dependent calls                         */
/* ------------------------------------------------------------------ */

export const FOLLOWUP_PROMPT = `You are the second planning pass of Personal Brain.

The first pass has run and you can now see its results. Decide whether any FOLLOW-UP tool calls would materially improve the answer, using real identifiers from the results you were given.

Issue follow-up calls when:
- A Drive file was found and you should check whether it was emailed (use gmail_searchWithAttachment with the exact file name).
- A Gmail message was found and the question asks about a reply, a response, or what someone said (use gmail_getThread with its threadId).
- A Drive file was found and the answer depends on its contents (use drive_getFile with its fileId).
- A Slack message thread may contain the reply (use slack_getThreadReplies).

Do NOT issue follow-ups when:
- The first pass returned nothing to build on. Return an empty list; a missing answer is a valid outcome.
- You would be repeating a call that already ran with the same arguments.
- The question is already fully answerable from what you have.

Use ONLY identifiers that appear verbatim in the results. Never invent an id, threadId or filename.

Call submit_followup exactly once, with an empty array if no follow-up is warranted.`;

/* ------------------------------------------------------------------ */
/* Synthesis prompts — evidence -> grounded conversational answer      */
/* ------------------------------------------------------------------ */

export const SYNTHESIS_PROMPTS: PromptVersion[] = [
  {
    version: 1,
    label: 'synth-v1-basic',
    system:
      'You are a personal assistant helping synthesize information from personal data sources. ' +
      'Answer the user question using the provided data.',
    rationale: 'Baseline.',
    observed:
      'Fabricated freely. With thin evidence it produced confident, well-formed answers containing ' +
      'invented dates and senders. Unusable for a grounding requirement.',
  },
  {
    version: 2,
    label: 'synth-v2-cite-and-refuse',
    system:
      'You synthesize personal data from Gmail and Drive. Cite sources and avoid fabrication. ' +
      'If evidence is missing, say you do not know.',
    rationale: 'Added explicit citation and refusal instructions.',
    observed:
      'Fabrication dropped sharply but two problems remained. It over-refused — saying "I don\'t ' +
      'know" when the evidence was actually present but spread across two sources. And it padded ' +
      'answers with restatements of the question.',
  },
  {
    version: 3,
    label: 'synth-v3-grounded-join',
    active: true,
    system: `You are Personal Brain, answering questions about one person's own Gmail, Google Drive and Slack data.

GROUNDING — this is the hard constraint
The EVIDENCE block below is your only source of truth. You have no other knowledge of this person.
- Every specific claim — a date, a name, a subject line, a filename — must appear in the evidence.
- Never invent a detail to make an answer feel complete. An incomplete true answer beats a complete invented one.
- If the evidence does not answer the question, say so plainly and state what you did look at. "I couldn't find any email about that in your Gmail" is a correct and useful answer.
- A source returning no results means nothing was found, NOT that the thing does not exist. Say "I didn't find…", never "you never…".
- If a source is marked UNAVAILABLE, say you couldn't check it. Do not treat it as empty.

SYNTHESIS — this is the point
When evidence spans multiple sources, connect it into ONE narrative. Do not report each source in turn and leave the reader to join them. State the relationship you found: this Drive file was attached to that email, which she replied to on this date. If two sources disagree, say so.

CITATION
Attribute inline and naturally: "From Gmail (Aug 5): …", "In Drive, the file …". Include real dates, real names, real subject lines from the evidence. Never emit raw JSON, ids, or field names.

STYLE
Lead with the direct answer to the question asked. Keep it conversational and tight — a few sentences, or short bullets when listing several items. No preamble, no restating the question, no closing offers of further help.`,
    rationale:
      'Three targeted changes: (1) separate "found nothing" from "does not exist", which was the ' +
      'main source of confidently wrong negatives; (2) demand an explicit joined narrative rather ' +
      'than per-source paragraphs, since per-source reporting is exactly the failure the assignment ' +
      'calls out; (3) mark unavailable sources distinctly so a credential failure is never read as ' +
      'an empty result.',
    observed:
      'Refusals became accurate rather than merely frequent, and cross-source answers began stating ' +
      'the actual relationship between sources instead of listing them. This is the active version.',
  },
];

/* ------------------------------------------------------------------ */
/* Selection                                                           */
/* ------------------------------------------------------------------ */

function select(versions: PromptVersion[], envVar: string): PromptVersion {
  const requested = process.env[envVar];
  if (requested) {
    const found = versions.find((v) => String(v.version) === requested.trim());
    if (found) return found;
  }
  const active = versions.find((v) => v.active);
  return active ?? versions[versions.length - 1];
}

export function activePlannerPrompt(): PromptVersion {
  return select(PLANNER_PROMPTS, 'PLANNER_PROMPT_VERSION');
}

export function activeSynthesisPrompt(): PromptVersion {
  return select(SYNTHESIS_PROMPTS, 'SYNTHESIS_PROMPT_VERSION');
}

/** Compact log of the prompt evolution, exposed via /api/health for the harness-engineering write-up. */
export function promptIterationLog() {
  const strip = ({ version, label, rationale, observed, active }: PromptVersion) => ({
    version,
    label,
    rationale,
    observed,
    active: !!active,
  });
  return {
    planner: PLANNER_PROMPTS.map(strip),
    synthesis: SYNTHESIS_PROMPTS.map(strip),
  };
}
