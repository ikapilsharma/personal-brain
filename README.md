# Personal Brain

A conversational agent over personal data. It answers natural-language questions by retrieving from
**Gmail** and **Google Drive** (plus **Slack**, optionally) and reasoning **across** those sources in
a single grounded answer.

The point is not retrieval. It is the join: *"Did I ever send Priya the contract draft, and did she
reply?"* requires finding the file in Drive, proving it was attached to an email in Gmail, and
reading that thread for a response. One answer, three dependent lookups, two services.

Built spec-first — see [SPEC.md](SPEC.md). Every module cites the requirement it implements.

---

## Quick start

```bash
npm install
cp .env.example .env.local     # then fill it in — see Configuration below
npm run dev                    # http://localhost:3000
```

The app **starts and renders with zero credentials**. It reports which connectors are unconfigured
in the header rather than crashing, so you can see the UI before wiring anything up.

---

## Configuration

### 1. Google (required — this is the Gmail + Drive half)

In [Google Cloud Console](https://console.cloud.google.com/):

1. Create or select a project.
2. **APIs & Services → Library** → enable **Gmail API** and **Google Drive API**.
3. **APIs & Services → OAuth consent screen** → External → add yourself as a Test user.
4. **APIs & Services → Credentials** → Create Credentials → **OAuth client ID** → *Web application*.
5. Under *Authorized redirect URIs*, add `http://localhost:53682/oauth2callback`.
6. Put the client id and secret in `.env.local`, then run:

```bash
npm run auth:google
```

This opens a consent flow, captures the callback, and prints a `GOOGLE_REFRESH_TOKEN` to paste into
`.env.local`. Scopes requested are **read-only** (`gmail.readonly`, `drive.readonly`).

> Port 53682 is used instead of 3000 so the auth flow doesn't collide with `npm run dev`.

### 2. OpenAI (required)

```
OPENAI_API_KEY=sk-...
```

Used for both planning and synthesis. Defaults to `gpt-4o`; override with `OPENAI_MODEL`.

### 3. Slack (optional)

```
SLACK_BOT_TOKEN=xoxb-...
```

Leave blank and everything else works unchanged. Note that Slack's `search.messages` API requires a
**user** token (`xoxp-`); with a bot token, `slack_getMessages` still reads channels the bot is in.

### 4. Storage — gbrain

**The real [garrytan/gbrain](https://github.com/garrytan/gbrain) is the active backend.** Every query
is written into a live PGLite-backed brain via `gbrain capture --file`, and is retrievable with
`gbrain search`. Verify with `curl -s localhost:3000/api/health | grep -A2 store` — it reports
`"kind": "gbrain"`.

Setup (already done on this machine):

```bash
curl -fsSL https://bun.sh/install | bash        # gbrain requires Bun >= 1.3.10
bun install -g github:garrytan/gbrain           # NOT npm — see below
gbrain init --pglite                            # 2s local brain, no Docker
gbrain doctor                                   # expect ~90/100, all checks OK
```

Then in `.env.local`:

```bash
BRAIN_STORE=gbrain
GBRAIN_BIN=/absolute/path/to/.bun/bin/gbrain    # needed because the Next dev server
                                                # may not inherit ~/.bun/bin on PATH
```

`BRAIN_STORE` selects the backend: `auto`, `gbrain` (active), `json`, or `memory`.

#### Why it is reached through the CLI rather than `import`

**gbrain cannot be imported as a library into this app**, for reasons worth stating plainly:

- It is **not published to npm**. The npm package named `gbrain` is an unrelated GPU ML library, and
  gbrain's own README warns against installing it.
- Its package entry points are raw TypeScript (`"main": "src/core/index.ts"`) and its `engines` field
  requires **Bun**, so a Next.js/Node runtime cannot load it.
- It is a PGLite/Postgres-backed daemon with a CLI and MCP server — an agent brain, not a JSON store.

So gbrain is addressed through a seam (`BrainStore` in [src/lib/gbrain.ts](src/lib/gbrain.ts)) with
three implementations:

| Backend | When it's used | What it does |
|---|---|---|
| `gbrain` | **active here** | writes each query as markdown via `gbrain capture --file`, the real documented ingestion command, plus a JSONL mirror |
| `json` | fallback | append-only JSONL of gbrain-shaped records under `GBRAIN_STORAGE_PATH` |
| `memory` | read-only filesystem (Vercel) | per-process buffer, so persistence can never break a request |

The gbrain adapter writes each record **twice**: markdown into the brain for semantic recall, and
JSONL locally for exact replay. gbrain's search returns ranked prose pages — right for recall, lossy
for the structured plan and evidence the history endpoint and eval harness need to read back
verbatim.

Confirm a query landed in the brain:

```bash
gbrain search "Personal Brain query"
# [1.0284] inbox/2026-08-09-d8e5a1e8 -- # Personal Brain query — 2026-08-09T08:30:46.863Z
```

---

## Usage

Open <http://localhost:3000> and ask. The header shows live connector status; each answer shows its
routing decision and an expandable **retrieval trace** listing every tool call, its purpose, result
count and latency — including whether a dependent second pass ran.

### Tier 1 — single source

- "Summarise the most recent email in my inbox"
- "What are my most recently modified Drive documents?"

### Tier 2 — cross-source

- "Did I ever send Priya the contract draft, and did she reply?"
- "What jobs have I applied to, and did I submit the take-home for each?"
- "Have I emailed anyone a document that is also in my Drive? Who, and when?"

### Endpoints

| Route | Purpose |
|---|---|
| `POST /api/ask` | Ask a question. Streams SSE. |
| `GET /api/health` | Connector status, active prompts, storage backend, prompt iteration log. |
| `GET /api/history` | Recent queries. `?limit=`, `?similarTo=`. |
| `GET /api/eval` | Run the eval suite. `?mode=router\|full\|all`, `?only=id1,id2`. |

---

## How it works

```
Chat UI ──POST /api/ask──▶ ask handler
                             │
                     ┌───────┴────────┐
                     │ 1. plan        │  queryRouter.planQuery  → QueryPlan {tier, tools, reasoning}
                     │ 2. execute     │  registry.executeToolCalls (concurrent, failures are values)
                     │ 3. JOIN        │  queryRouter.planFollowUp → dependent calls  ← the hard part
                     │ 4. execute     │
                     │ 5. reason      │  openai.streamAnswer (evidence-only, streamed)
                     │ 6. persist     │  gbrain.storeQuery
                     └────────────────┘
```

**Why two planning passes.** A single-pass planner physically cannot express *"find the file, then
search email for that file's name"* — the second query's argument doesn't exist until the first
returns. So pass 1 plans only what the question alone makes knowable, and pass 2 sees the results and
issues dependent calls using **real** identifiers. Without this hop, "cross-source" degenerates into
two unrelated searches run side by side, which is exactly the failure the assignment calls out.

**Grounding.** The synthesis prompt receives retrieved evidence as its only source of truth, and
distinguishes three states that are easy to conflate: a source returned nothing, a source was never
consulted, and a source failed. An empty result is reported as *"I didn't find…"*, never *"you never
…"* — the eval suite asserts this explicitly.

---

## Evals

```bash
npm run dev                    # in one terminal
npm run eval                   # router cases — fast, no credentials needed
npm run eval -- --mode=full    # end-to-end, hits Gmail/Drive/OpenAI
npm run eval -- --mode=all
```

12 cases across four groups: Tier 1 routing, Tier 2 routing, end-to-end grounding, and
hallucination resistance (questions about entities that cannot exist — the system must refuse rather
than invent). Full-mode cases are **skipped, not passed**, when credentials are absent, so an
unconfigured run can't look green. Results are written to `evals/results.json`.

Evals call the same `retrieve()` pipeline the chat endpoint uses, so a green suite is evidence about
the shipped path rather than a parallel test-only implementation.

---

## Deploying to Vercel

```bash
npm i -g vercel
vercel
```

Add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` and `OPENAI_API_KEY` in
**Project Settings → Environment Variables**, then redeploy.

Storage falls back to `memory` automatically on Vercel, because serverless functions have a
read-only filesystem outside `/tmp`. Answering is unaffected; only cross-invocation history is.
For durable history on Vercel, point `BRAIN_STORE=gbrain` at a hosted gbrain instance.

---

## Spec → code traceability

The spec was written first and is the authority; requirement IDs (`R-*`) appear in source comments.

| Requirement | Implementation |
|---|---|
| **R-1.1** Gmail connector | [src/connectors/gmail.ts](src/connectors/gmail.ts) |
| **R-1.2** Drive connector | [src/connectors/drive.ts](src/connectors/drive.ts) |
| **R-1.3** Slack, optional | [src/connectors/slack.ts](src/connectors/slack.ts) |
| **R-1.4** Structured tool definitions | [src/connectors/types.ts](src/connectors/types.ts), `GMAIL_TOOLS` / `DRIVE_TOOLS` / `SLACK_TOOLS` |
| **R-1.5** Graceful degradation | [src/connectors/registry.ts](src/connectors/registry.ts) — `executeToolCall` never throws |
| **R-2.1–2.6** gbrain persistence | [src/lib/gbrain.ts](src/lib/gbrain.ts) — `BrainStore` + three adapters |
| **R-3.1–3.5** Chat UI, streaming, trace | [src/pages/index.tsx](src/pages/index.tsx) |
| **R-4.1–4.3** Tier routing | [src/lib/queryRouter.ts](src/lib/queryRouter.ts) — `planQuery` |
| **R-4.2** Cross-source join | [src/lib/queryRouter.ts](src/lib/queryRouter.ts) — `planFollowUp`; orchestrated in [src/lib/pipeline.ts](src/lib/pipeline.ts) |
| **R-5.1–5.5** Grounding | [src/lib/prompts.ts](src/lib/prompts.ts) — `synth-v3-grounded-join`; [src/lib/openai.ts](src/lib/openai.ts) |
| **R-6.1** Tools as function-calling contracts | [src/lib/queryRouter.ts](src/lib/queryRouter.ts) — `PLAN_TOOL`, `toolCatalogue()` |
| **R-6.2** Planner/synthesiser separation | `queryRouter.ts` vs `openai.ts` |
| **R-6.3, R-6.5** Eval harness | [src/lib/evalHarness.ts](src/lib/evalHarness.ts), [src/pages/api/eval.ts](src/pages/api/eval.ts) |
| **R-6.4** Prompt iteration log | [src/lib/prompts.ts](src/lib/prompts.ts), narrated in [ENGINEERING.md](ENGINEERING.md) |
| **§6.1** gbrain decision | [src/lib/gbrain.ts](src/lib/gbrain.ts) header comment |

Design decisions, the prompt evolution and what failed along the way: [ENGINEERING.md](ENGINEERING.md).

---

## Project layout

```
src/
  connectors/
    types.ts        structured tool definitions + connector contract
    googleAuth.ts   shared OAuth2 client (read-only scopes)
    gmail.ts        gmail_search | getThread | getAttachments | searchWithAttachment
    drive.ts        drive_search | getFile | listInFolder
    slack.ts        slack_search | getMessages | getThreadReplies   (optional)
    registry.ts     dispatch, availability, failure-to-value conversion
  lib/
    queryRouter.ts  two-pass planner (LLM function-calling + heuristic fallback)
    pipeline.ts     plan → execute → join → execute   (shared by /api/ask and evals)
    openai.ts       streamed grounded synthesis + evidence rendering
    prompts.ts      versioned prompt registry with rationale
    gbrain.ts       BrainStore + gbrain CLI / JSON / memory adapters
    evalHarness.ts  12 cases: routing, grounding, hallucination resistance
    logger.ts       [Tag] logging
  pages/
    index.tsx       chat UI
    api/ask.ts      SSE endpoint
    api/eval.ts     eval endpoint
    api/history.ts  query history
    api/health.ts   what's actually wired up
scripts/
  get-refresh-token.mjs   one-time Google OAuth helper
  run-evals.mjs           eval CLI, writes evals/results.json
```

---

## Limitations

Stated plainly rather than discovered later:

- **Read-only.** Nothing is ever written to Gmail or Drive.
- **PDF contents are not extracted.** Drive returns text for Google-native docs and plain-text
  formats; PDFs and images contribute metadata only, and the answer says so rather than guessing.
- **Gmail search is lexical**, not semantic. The planner translates questions into Gmail query
  syntax, so recall depends on that translation being reasonable.
- **Single user.** One owner's refresh token, no accounts or sessions.
- **`findSimilarQueries` is lexical overlap**, not embeddings — it exists to spot repeated eval
  queries, not to do semantic retrieval.
