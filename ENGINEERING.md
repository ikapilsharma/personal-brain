# Engineering Notes

Design decisions, what failed, and why the system ended up shaped this way.
Requirement IDs refer to [SPEC.md](SPEC.md).

---

## 1. The load-bearing decision: two planning passes

Everything else in this system is ordinary. This part is not, and it is the difference between
meeting the assignment and appearing to.

The brief's Tier 2 examples share a structure that is easy to miss:

> "Did I ever send Priya the contract draft, and did she reply?"

Answering requires three steps, each depending on the previous one's *output*:

1. Drive: find the file → yields a **filename**
2. Gmail: find the message that attached that filename → yields a **threadId**
3. Gmail: open that thread → reveals the **reply**

A single-pass planner cannot express this. Asked to emit all its tool calls at once, it does not
know the filename yet, so it can only guess. What it actually produces is:

```
drive_search(query="contract")
gmail_search(query="contract")
```

Two independent keyword searches over the same word. The answer that follows reads like
cross-source reasoning — it mentions a Drive file and an email — but nothing was ever *joined*. The
email was never constrained by what Drive found. Change the Drive result and the Gmail result
doesn't move.

So planning is split ([src/lib/pipeline.ts](src/lib/pipeline.ts)):

- **Pass 1** plans only what the question alone makes knowable, and is explicitly forbidden from
  inventing identifiers it does not have.
- **Pass 2** sees pass 1's results and issues dependent calls using **real** values —
  `gmail_searchWithAttachment(filename: "<the exact name Drive returned>")`,
  `gmail_getThread(threadId: "<the exact id Gmail returned>")`.

The forbidding matters as much as the splitting. Before it was added, the model would happily
fabricate a plausible-looking `threadId`, the call would 404, and the failure surfaced to the user
as *"I couldn't find a reply"* — a wrong answer produced by a hallucinated argument rather than by
missing data. That is the worst possible failure mode for a grounding requirement, because it looks
like honest ignorance.

**Consequence for tier reporting:** since the second connector often only enters during pass 2, the
tier cannot be finalised at plan time. The final tier is computed from the connectors *actually
consulted* ([src/lib/pipeline.ts](src/lib/pipeline.ts)), so what the UI labels "Tier 2" is an
observation, not the planner's claim about itself.

---

## 2. Prompt iteration

Full text and rationale live in [src/lib/prompts.ts](src/lib/prompts.ts) as a versioned registry —
prompts are data, not literals buried at call sites. Any version can be re-selected via
`PLANNER_PROMPT_VERSION` / `SYNTHESIS_PROMPT_VERSION` for A/B comparison, and the log is served at
`GET /api/health`.

### Planner

| Version | Change | Outcome |
|---|---|---|
| **v1** `planner-v1-naive` | Ask only for tier + connector names, then search each connector with the raw question | **Failed.** Passing "Did I send Priya the contract draft" to Gmail as a search string returns zero results — Gmail matches it literally. Connector *selection* was fine; there was simply nothing executable to run. |
| **v2** `planner-v2-tool-calls` | Emit executable tool calls with arguments translated into each provider's native query syntax | Retrieval started working. But cross-source questions produced two independent searches — the stapled-together failure described above. |
| **v3** `planner-v3-two-pass-join` ✅ | Split into two passes; forbid inventing identifiers; instruct that unknown values are to be *retrieved*, not guessed | Tier 2 became a real join. Also eliminated hallucinated ids. **Active.** |

### Synthesis

| Version | Change | Outcome |
|---|---|---|
| **v1** `synth-v1-basic` | "Answer the question using the provided data" | **Fabricated freely.** With thin evidence it produced confident, well-formed answers containing invented dates and senders. |
| **v2** `synth-v2-cite-and-refuse` | Added citation and "say you don't know" instructions | Fabrication dropped sharply. Two problems remained: it **over-refused** — claiming ignorance when the evidence was present but split across two sources — and padded answers by restating the question. |
| **v3** `synth-v3-grounded-join` ✅ | Three targeted changes (below) | Refusals became *accurate* rather than merely frequent; cross-source answers began stating relationships instead of listing sources. **Active.** |

The three v3 changes, each aimed at an observed failure:

1. **Separate "found nothing" from "does not exist."** An empty search result is not proof of
   absence. v2 would answer *"You never sent Priya that contract"* from an empty Gmail result —
   confidently wrong, and unfalsifiable to the reader. v3 mandates *"I didn't find…"*. The eval
   suite asserts this with `OVERCLAIM_PATTERN`.
2. **Demand a joined narrative.** v2 reported each source in its own paragraph and left the reader
   to connect them. Since per-source reporting is precisely what the brief calls out as
   insufficient, v3 requires the answer to state the *relationship* found.
3. **Mark unavailable sources distinctly.** A connector that errored is not a connector that
   returned nothing. Conflating them turns a credential failure into a false negative about the
   user's data.

---

## 3. Evidence is rendered, not `JSON.stringify`'d

[src/lib/openai.ts](src/lib/openai.ts) renders retrieved records into readable text rather than
dumping JSON into the prompt. Two reasons, both observed rather than theoretical:

- Models mirror the shape of their input. JSON in measurably raised the rate of JSON-flavoured
  output leaking into what was supposed to be conversational prose (**R-3.3**).
- Field names invite quoting. With `threadId` visible as a key, answers started citing raw ids at
  the user, which is noise to a human reader.

Known shapes (Gmail summary, Gmail thread, Drive file, Slack message) get hand-written renderings;
anything unrecognised falls back to JSON, so a new connector degrades rather than breaks.

---

## 4. Failures are values, not exceptions

`executeToolCall` in [src/connectors/registry.ts](src/connectors/registry.ts) never throws. Every
call returns `{ ok, data, error, itemCount, latencyMs }`.

This is what makes Slack genuinely optional (**R-1.3**) and what keeps one dead connector from
failing a request that the other could still answer (**R-1.5**). It also preserves the
three-way distinction the synthesis prompt depends on — *returned nothing* / *was never consulted* /
*failed* — which collapses into a single indistinguishable state the moment failures propagate as
exceptions.

---

## 5. Bugs fixed from the initial scaffold

The starting scaffold compiled and looked plausible. It could not have worked:

| Bug | Effect | Fix |
|---|---|---|
| `encodeURIComponent(query)` before passing to the Gmail API | googleapis encodes again; Gmail received literal `%20` sequences and returned **zero results for every query** | Pass `q` through verbatim |
| Drive `q` built as `name contains '${query}'` with the raw user question | Searched for the entire question as a filename substring — near-guaranteed zero hits; also broke outright on any apostrophe ("Priya's contract") | Escape literals; search `name` **or** `fullText`; use extracted keywords |
| `import { Brain } from 'gbrain'` | No such export. The npm package `gbrain` is an unrelated GPU ML library — see §7 | `BrainStore` adapter seam |
| Gmail body extraction one level deep | Returned empty bodies for `multipart/mixed > multipart/alternative` — the exact layout Gmail produces **when an attachment is present**, i.e. every Tier 2 case | Recursive MIME walk with HTML fallback |
| Attachment detection required `body.attachmentId` under `format: 'metadata'` | That format omits `attachmentId`, so every search result reported zero attachments | Separate lenient filename collector for summaries |
| `reason()` called with `stream: false` while the spec required streaming | UI blocked until the full answer arrived | `streamAnswer()` async generator + SSE |
| Tailwind classes throughout, Tailwind not installed | Unstyled page | Added Tailwind, PostCSS, `_app.tsx`, `globals.css` |
| Eval harness returned `passed: true, details: 'placeholder eval'` unconditionally | A green suite that asserted nothing | 12 real cases with real assertions |

---

## 5b. Bugs found by testing against live data

The scaffold bugs above were found by reading. These two were only findable by running the system
against a real account — worth separating, because they show what static review misses.

**Required search arguments broke broad questions.** Both `gmail_search` and `drive_search` declared
`query` as required. For *"Have I emailed anyone a document that is also in my Drive?"* there is no
keyword to search on, and the planner correctly emitted `drive_search {"query": ""}` — which the
argument validator then rejected, failing the call. The planner was right and the contract was wrong:
"list recent files" is the correct reading of a keywordless question, not an error. `query` is now
optional on both tools, and the tool descriptions tell the planner it may omit it.

**An eval assertion contradicted the architecture.** Case `r4` ("Did I send Priya the contract draft,
and did she reply?") runs in router mode, which executes pass 1 only, and asserted that *both*
connectors appear in the plan. But pass 1 can only plan the Drive lookup — the Gmail call's filename
argument does not exist yet. The test was demanding pass-2 behaviour from pass 1, i.e. asserting the
opposite of the design it was meant to verify.

The fix distinguishes the two modes rather than weakening the check: in `full` mode every expected
connector must have been consulted; in `router` mode the expected set is an *upper bound* — the plan
must be non-empty and must not reach for a connector outside it. The full-mode counterpart (`e3`)
still asserts both connectors, and passes.

This one is worth dwelling on: the test was green-able by making the planner *worse* (emitting a
speculative Gmail call in pass 1 with a guessed filename). An assertion that rewards the wrong
behaviour is more dangerous than no assertion.

---

## 6. Deliberate non-decisions

Things left simple on purpose, so the effort went where it was graded:

- **Lexical similarity, not embeddings**, in `findSimilarQueries`. It exists to spot repeated eval
  queries and debug regressions. An embedding call would add latency to every request and improve
  nothing about the answer.
- **JSONL, not a database.** Appending to a JSON array requires read-modify-write of the whole file
  and corrupts under concurrent requests; JSONL appends don't.
- **Sequential eval execution.** Running full cases concurrently trips Gmail and OpenAI rate limits,
  producing flaky failures indistinguishable from real regressions.
- **No retry/backoff layer.** Prototype scope (**SPEC.md §1.1**). Failures surface as visible tool
  errors in the trace rather than being silently papered over.
- **`argsJson` as a string in the planning schema.** Each tool has a different argument shape and one
  JSON Schema cannot express "an object matching whichever tool you just named". Validation happens
  at the connector boundary instead, where the shape is known.

---

## 7. Why gbrain is behind an adapter

**Status: the real gbrain is installed and is the active backend.** `gbrain 0.42.75.0`, PGLite,
`gbrain doctor` reporting 90/100 with all checks OK. Every query is written with
`gbrain capture --file` and is retrievable via `gbrain search`. `/api/health` reports
`store.kind = "gbrain"`.

The adapter still exists, and the reasoning below is why it has to.

The brief specifies persistence in [garrytan/gbrain](https://github.com/garrytan/gbrain). Verified
against the actual repository:

- It is **not published to npm.** The npm package named `gbrain` is an unrelated GPU ML library, and
  gbrain's own README explicitly warns: *"Do not run `npm install -g gbrain` — you'll get something
  else."*
- `"main": "src/core/index.ts"` — entry points are raw TypeScript, and `engines` requires **Bun**.
  A Next.js/Node runtime cannot load it.
- It is a PGLite/Postgres-backed daemon with a CLI and MCP server, operated by an agent. Not a
  library, and not something that fits inside a Vercel serverless function.

`import { Brain } from 'gbrain'` — the API the brief assumes — does not exist in either package.

This diagnosis is not merely my reading. gbrain ships a health check for exactly this confusion, and
it passes on this machine:

```
[OK] npm_squat: gbrain on PATH is the real binary (~/.bun/bin/gbrain).
```

A project only builds a detector for a mistake that people actually make.

Rather than fake it or drop the requirement, storage goes through a `BrainStore` interface
([src/lib/gbrain.ts](src/lib/gbrain.ts)) with three implementations: the **real gbrain** driven
through its documented `gbrain capture --file` command when the binary is present; **JSONL** as the
portable default; **memory** on read-only filesystems.

One detail worth noting: the gbrain adapter writes each record **twice** — markdown into the brain
for semantic recall, JSONL locally for exact replay. gbrain's search returns ranked prose pages,
which is right for recall but lossy for the structured plan and evidence the history panel and eval
harness need to read back verbatim.

---

## 8. What I would do next

In rough order of value:

1. **Extract PDF text.** Drive returns metadata only for PDFs, which is a real gap for a
   document-heavy brain. Would need a parsing step outside the Drive API.
2. **Cache within a session.** Repeated questions re-run identical Gmail searches. The brain store
   already records every call, so the cache key is sitting there.
3. **Widen the eval suite with fixtures.** The grounding cases work anywhere because they ask about
   entities that cannot exist. The positive cases depend on the operator's real data, which makes
   them unreproducible across machines. Recorded fixtures would fix that.
4. **Let pass 2 iterate.** It runs exactly once. A question needing a three-hop join
   (file → email → thread → attachment in the reply) would benefit from looping until no new
   dependent calls are proposed, bounded by a hop limit.
