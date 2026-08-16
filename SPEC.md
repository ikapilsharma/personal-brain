# Personal Brain — Specification

**Status:** authoritative. Written before the bulk of implementation; all code traces back to a
requirement ID in this document. Requirement IDs (`R-*`) are referenced from source comments,
commit messages, and [README.md](README.md#spec--code-traceability).

---

## 1. Objective

Build a conversational agent over personal data that answers natural-language questions by pulling
facts from **two or more connected personal tools** and **reasoning across them in a single answer**.

The distinguishing capability is *synthesis*, not retrieval. Fetching from one API and
pretty-printing it is out of scope as a success criterion; correlating evidence from independent
sources into one grounded answer is the target.

### 1.1 Non-goals

Explicitly out of scope, so effort is not spent here:

- Multi-user support, accounts, or auth beyond a single owner's OAuth refresh token.
- Production-grade error taxonomies, retries with jitter, or circuit breakers.
- Novel retrieval algorithms or fine-tuning.
- Visual polish beyond a legible, responsive chat surface.

---

## 2. Functional Requirements

### R-1 Connected Tools (≥2)

| ID | Requirement |
|----|-------------|
| **R-1.1** | Gmail is integrated via the official Gmail API and exposes message search, full-thread retrieval, and attachment listing. |
| **R-1.2** | Google Drive is integrated via the official Drive API and exposes file search, file metadata + content preview, and folder listing. |
| **R-1.3** | Slack is integrated as an **optional** third source. When `SLACK_BOT_TOKEN` is absent the connector reports itself unavailable and the system degrades gracefully rather than failing. |
| **R-1.4** | Every connector operation is declared as a **structured tool definition** (`name`, `description`, JSON-Schema `parameters`) so the planner can select operations programmatically rather than through ad-hoc string matching. |
| **R-1.5** | A connector that is unconfigured or errors must not crash a request. It returns a typed failure that is surfaced to the reasoning layer as "this source was unavailable". |

### R-2 Persistence in gbrain

| ID | Requirement |
|----|-------------|
| **R-2.1** | Every query is persisted with: `source`, `query`, `results`, `timestamp`, `reasoning`. |
| **R-2.2** | Storage is addressed through a single `BrainStore` interface so the backing implementation is swappable. |
| **R-2.3** | A **gbrain CLI adapter** targets the real [garrytan/gbrain](https://github.com/garrytan/gbrain) brain when the `gbrain` binary is on `PATH`. See §6.1 for why this is CLI-shaped rather than a library import. |
| **R-2.4** | A **JSON-file adapter** is the portable default, writing gbrain-shaped records to `GBRAIN_STORAGE_PATH`. |
| **R-2.5** | A **memory adapter** is used automatically on read-only filesystems (e.g. Vercel serverless) so persistence failures never break a request. |
| **R-2.6** | Stored records support query history retrieval and similar-query lookup, for debugging and eval loops. |

### R-3 Query Interface

| ID | Requirement |
|----|-------------|
| **R-3.1** | The interface is a **web chat UI**. CLI and `curl` are not the delivery surface. |
| **R-3.2** | Responses **stream** token-by-token; the UI renders progressively rather than waiting for completion. |
| **R-3.3** | Answers are conversational prose. Raw JSON or search dumps must never be shown as the answer body. |
| **R-3.4** | The UI surfaces the routing decision (tier + connectors consulted) so the cross-source claim is visible, not asserted. |
| **R-3.5** | Loading and error states are handled and displayed; the layout is responsive. |

### R-4 Cross-Source Reasoning

| ID | Requirement |
|----|-------------|
| **R-4.1** | **Tier 1** — a single connector suffices. Example: *"Find the email from Stripe about the failed payment."* |
| **R-4.2** | **Tier 2** — two or more connectors are required, and the answer depends on **joining** their results. Example: *"Did I ever send Priya the contract draft, and did she reply?"* (Drive locates the file → Gmail finds the message that carried it → Gmail thread reveals the reply.) |
| **R-4.3** | The router emits a `QueryPlan` containing an explicit `reasoning` field justifying the tier and connector selection. |
| **R-4.4** | At least one Tier 2 pattern must work end-to-end against real data. |

### R-5 Correctness & Grounding

| ID | Requirement |
|----|-------------|
| **R-5.1** | Every factual claim must be traceable to a retrieved record. Fabrication is a defect. |
| **R-5.2** | When evidence is missing or ambiguous, the system says so plainly instead of guessing. "I don't know" is a correct answer. |
| **R-5.3** | Claims cite their origin inline (e.g. *"From Gmail (Aug 3): …"*, *"From Drive: …"*). |
| **R-5.4** | Answers include concrete specifics — dates, senders, filenames — drawn from the fetched records. |
| **R-5.5** | The reasoning layer receives **only** retrieved evidence as ground truth, and is instructed that absence of evidence is not evidence of absence. |

---

## 3. Architecture

```
Chat UI (Next.js / React)
      │  POST /api/ask   (SSE stream back)
      ▼
Ask handler ── 1. plan ──▶ Query Router ──▶ QueryPlan {tier, connectors, toolCalls, reasoning}
               2. exec ──▶ Connector Registry ──▶ Gmail | Drive | Slack  (structured tools)
               3. store ─▶ BrainStore (gbrain CLI | JSON file | memory)
               4. reason ▶ OpenAI (streamed synthesis over evidence only)
               5. store ─▶ BrainStore (answer + plan)
```

### 3.1 Request lifecycle

1. **Plan** — the router converts a natural-language question into a `QueryPlan`: a tier, a set of
   connectors, and a concrete list of typed tool calls with real search arguments.
2. **Execute** — the registry dispatches each tool call. Failures are captured, not thrown.
3. **Join** *(Tier 2 only)* — a second planning pass may issue follow-up tool calls whose arguments
   depend on first-pass results (e.g. search Gmail for a filename that Drive just returned). This
   dependent second hop is what makes an answer genuinely cross-source rather than two lookups
   stapled together.
4. **Reason** — evidence is serialized into a grounded prompt and streamed through the LLM.
5. **Persist** — question, plan, evidence, and answer are written to the brain store.

### 3.2 Why a two-pass planner

A single-pass planner cannot express "find the file, *then* search email for that file's name",
because the second query's argument is unknown until the first returns. Tier 2 questions in the
assignment are all of this shape, so the join hop is load-bearing rather than decorative (**R-4.2**).

---

## 4. Interfaces

### 4.1 `QueryPlan` (R-4.3)

```ts
interface QueryPlan {
  queryType: "tier1" | "tier2";
  connectors: ConnectorName[];
  toolCalls: PlannedToolCall[];
  reasoning: string;        // why this plan — required, for SDD traceability
  planner: "llm" | "heuristic";
}
```

### 4.2 `BrainRecord` (R-2.1)

```ts
interface BrainRecord {
  id: string;
  source: ConnectorName | "personal-brain";
  query: string;
  results: EvidenceBundle[];
  timestamp: string;        // ISO-8601
  reasoning: string;
}
```

### 4.3 `POST /api/ask`

Request `{ "question": string }`. Response `text/event-stream`:

```
data: {"type":"plan","plan":{...}}
data: {"type":"chunk","chunk":"Yes, "}
data: {"type":"chunk","chunk":"you "}
data: {"type":"done","recordId":"..."}
data: [DONE]
```

---

## 5. Harness Engineering (bonus)

| ID | Requirement |
|----|-------------|
| **R-6.1** | Connector operations are structured tool definitions with JSON Schema, consumed directly by the planner's function-calling interface. |
| **R-6.2** | The planner is a distinct reasoning stage from the synthesizer — two prompts with separate contracts, separately testable. |
| **R-6.3** | An eval harness runs a fixed suite asserting router tier, connector selection, source citation, and grounding refusal behaviour. |
| **R-6.4** | Prompt versions are stored in a registry with rationale and observed outcome; the active version is selectable. See [ENGINEERING.md](ENGINEERING.md). |
| **R-6.5** | Evals are reachable at `GET /api/eval` and via `npm run eval`, emitting pass/fail counts and per-case logs. |

---

## 6. Constraints & Decisions

### 6.1 gbrain is CLI-shaped, not a library import

`garrytan/gbrain` is a Bun-only agent brain (PGLite/Postgres backed) whose package entry points are
raw TypeScript and whose `engines` field requires Bun. It is **not published to npm** — the npm
package named `gbrain` is an unrelated GPU ML library, and gbrain's own README warns against
installing it. It therefore cannot be `import`ed into a Next.js/Node serverless runtime.

**Decision:** address gbrain through the `BrainStore` seam (**R-2.2**). The real brain is reached via
its CLI when present (**R-2.3**); a gbrain-shaped JSON store is the portable default (**R-2.4**).

### 6.2 Non-functional

- Runs locally with `npm run dev`; deployable to Vercel free tier.
- Configuration is entirely environment variables; no secrets in the repo.
- The app must start and render with **zero** credentials configured, reporting which connectors are
  unavailable rather than crashing (**R-1.5**).

---

## 7. Spec → Code Traceability

| Requirement | Implementation |
|---|---|
| R-1.1 | [src/connectors/gmail.ts](src/connectors/gmail.ts) |
| R-1.2 | [src/connectors/drive.ts](src/connectors/drive.ts) |
| R-1.3 | [src/connectors/slack.ts](src/connectors/slack.ts) |
| R-1.4, R-6.1 | [src/connectors/types.ts](src/connectors/types.ts), [src/connectors/registry.ts](src/connectors/registry.ts) |
| R-1.5 | [src/connectors/registry.ts](src/connectors/registry.ts) |
| R-2.* | [src/lib/gbrain.ts](src/lib/gbrain.ts) |
| R-3.* | [src/pages/index.tsx](src/pages/index.tsx) |
| R-4.*, R-6.2 | [src/lib/queryRouter.ts](src/lib/queryRouter.ts), [src/pages/api/ask.ts](src/pages/api/ask.ts) |
| R-5.* , R-6.4 | [src/lib/prompts.ts](src/lib/prompts.ts), [src/lib/openai.ts](src/lib/openai.ts) |
| R-6.3, R-6.5 | [src/lib/evalHarness.ts](src/lib/evalHarness.ts), [src/pages/api/eval.ts](src/pages/api/eval.ts) |
