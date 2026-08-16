/**
 * Chat UI.
 * [SPEC.md R-3.1] Web chat surface, not a CLI.
 * [SPEC.md R-3.2] Renders the SSE stream progressively as chunks arrive.
 * [SPEC.md R-3.3] Answers render as prose; raw records never surface as the answer body.
 * [SPEC.md R-3.4] The routing decision and retrieval trace are shown, so the cross-source claim
 *                 is visible evidence rather than an assertion.
 * [SPEC.md R-3.5] Loading and error states handled; responsive layout.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectorName, QueryPlan } from '../types';

interface TraceEntry {
  connector: ConnectorName;
  tool: string;
  purpose: string;
  ok: boolean;
  itemCount: number;
  latencyMs: number;
  error?: string;
}

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  plan?: QueryPlan;
  trace: { pass: 1 | 2; calls: TraceEntry[] }[];
  tier?: QueryPlan['queryType'];
  connectors?: ConnectorName[];
  error?: string;
  streaming: boolean;
}

interface ConnectorStatus {
  name: ConnectorName;
  configured: boolean;
  missing: string[];
}

interface Health {
  ready: boolean;
  /** True when the deployment requires a shared access code. [accessGate.ts] */
  gated?: boolean;
  connectors: ConnectorStatus[];
  llm: { configured: boolean; model: string };
  store: { kind: string; description: string };
}

const TIER1_EXAMPLES = [
  'Summarise the most recent email in my inbox',
  'What are my most recently modified Drive documents?',
  'Find emails with attachments from the last two weeks',
];

const TIER2_EXAMPLES = [
  'Did I ever send Priya the contract draft, and did she reply?',
  'What jobs have I applied to, and did I submit the take-home for each?',
  'Have I emailed anyone a document that is also in my Drive? Who, and when?',
];

let idCounter = 0;
const nextId = () => `m${++idCounter}`;

export default function HomePage() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  // Persisted so an assessor pastes the code once, not on every reload.
  const [accessCode, setAccessCode] = useState('');
  const [codeAccepted, setCodeAccepted] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth(null));

    const saved = typeof window !== 'undefined' ? window.localStorage.getItem('pb-access-code') : null;
    if (saved) {
      setAccessCode(saved);
      setCodeAccepted(true);
    }
  }, []);

  // Keep the newest content in view as tokens stream in.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  const patchLast = useCallback((patch: (message: Message) => Message) => {
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.slice();
      next[next.length - 1] = patch(next[next.length - 1]);
      return next;
    });
  }, []);

  const send = useCallback(
    async (question: string) => {
      const trimmed = question.trim();
      if (!trimmed || busy) return;

      setInput('');
      setBusy(true);

      const assistantId = nextId();
      setMessages((prev) => [
        ...prev,
        { id: nextId(), role: 'user', content: trimmed, trace: [], streaming: false },
        { id: assistantId, role: 'assistant', content: '', trace: [], streaming: true },
      ]);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const response = await fetch('/api/ask', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(accessCode ? { 'x-access-code': accessCode } : {}),
          },
          body: JSON.stringify({ question: trimmed }),
          signal: controller.signal,
        });

        if (response.status === 401) {
          // Wrong or missing code: clear it and send the visitor back to the gate.
          window.localStorage.removeItem('pb-access-code');
          setCodeAccepted(false);
          throw new Error('That access code was not accepted. Check the code and try again.');
        }

        if (!response.ok || !response.body) {
          const detail = await response.text().catch(() => '');
          throw new Error(detail || `Request failed with status ${response.status}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        // SSE frames are separated by a blank line. Chunk boundaries fall anywhere, so the
        // trailing partial frame is retained in `buffer` until its terminator arrives.
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const line = frame.split('\n').find((l) => l.startsWith('data:'));
            if (!line) continue;

            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;

            let event: any;
            try {
              event = JSON.parse(payload);
            } catch {
              continue;
            }

            if (event.type === 'chunk') {
              patchLast((m) => ({ ...m, content: m.content + event.chunk }));
            } else if (event.type === 'plan') {
              patchLast((m) => ({ ...m, plan: event.plan }));
            } else if (event.type === 'trace') {
              patchLast((m) => ({ ...m, trace: [...m.trace, { pass: event.pass, calls: event.calls }] }));
            } else if (event.type === 'done') {
              patchLast((m) => ({
                ...m,
                tier: event.tier,
                connectors: event.connectors,
                streaming: false,
              }));
            } else if (event.type === 'error') {
              patchLast((m) => ({ ...m, error: event.message, streaming: false }));
            }
          }
        }
      } catch (error) {
        const message =
          error instanceof DOMException && error.name === 'AbortError'
            ? 'Stopped.'
            : error instanceof Error
              ? error.message
              : 'Unable to reach the assistant.';
        patchLast((m) => ({ ...m, error: message, streaming: false }));
      } finally {
        patchLast((m) => ({ ...m, streaming: false }));
        setBusy(false);
        abortRef.current = null;
      }
    },
    [busy, patchLast, accessCode],
  );

  return (
    <main className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 px-4 py-4 sm:px-6">
        <div className="mx-auto flex max-w-4xl flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Personal Brain</h1>
            <p className="text-sm text-slate-400">
              Reasons across your Gmail and Google Drive in a single answer.
            </p>
          </div>
          <HealthBadge health={health} />
        </div>
      </header>

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
        <div className="mx-auto flex max-w-4xl flex-col gap-6">
          {health?.gated && !codeAccepted && (
            <AccessGate
              value={accessCode}
              onChange={setAccessCode}
              onSubmit={() => {
                if (!accessCode.trim()) return;
                window.localStorage.setItem('pb-access-code', accessCode.trim());
                setCodeAccepted(true);
              }}
            />
          )}
          {messages.length === 0 && !(health?.gated && !codeAccepted) && (
            <EmptyState onPick={send} disabled={busy} />
          )}
          {messages.map((message) =>
            message.role === 'user' ? (
              <UserBubble key={message.id} content={message.content} />
            ) : (
              <AssistantBubble key={message.id} message={message} />
            ),
          )}
        </div>
      </div>

      <footer className="border-t border-slate-800 bg-slate-950/95 px-4 py-4 sm:px-6">
        <form
          className="mx-auto flex max-w-4xl gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send(input);
          }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy || (!!health?.gated && !codeAccepted)}
            placeholder={
              health?.gated && !codeAccepted
                ? 'Enter the access code above to begin'
                : 'Ask about your email and documents…'
            }
            aria-label="Your question"
            className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-4 py-3 text-sm outline-none placeholder:text-slate-500 focus:border-slate-500 disabled:opacity-60"
          />
          {busy ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="rounded-lg border border-slate-700 px-4 py-3 text-sm font-medium text-slate-300 hover:bg-slate-800"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              className="rounded-lg bg-blue-600 px-5 py-3 text-sm font-medium hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Ask
            </button>
          )}
        </form>
      </footer>
    </main>
  );
}

/* ------------------------------------------------------------------ */

function HealthBadge({ health }: { health: Health | null }) {
  if (!health) return null;

  const connected = health.connectors.filter((c) => c.configured);
  const missing = health.connectors.filter((c) => !c.configured);

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {connected.map((c) => (
        <span
          key={c.name}
          className="rounded-full border border-emerald-800 bg-emerald-950 px-2.5 py-1 font-medium text-emerald-300"
        >
          {c.name} connected
        </span>
      ))}
      {missing.map((c) => (
        <span
          key={c.name}
          title={`Missing: ${c.missing.join(', ')}`}
          className="rounded-full border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-500"
        >
          {c.name} off
        </span>
      ))}
      <span className="rounded-full border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-400">
        {health.store.kind}
      </span>
    </div>
  );
}

/**
 * Access gate. Shown only when the deployment sets ACCESS_CODE.
 * Not a login — one shared secret, one owner. See src/lib/accessGate.ts for why it exists.
 */
function AccessGate({
  value,
  onChange,
  onSubmit,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="flex flex-col gap-3 rounded-xl border border-amber-800/60 bg-amber-950/20 p-6"
    >
      <div>
        <h2 className="text-base font-semibold text-amber-200">Access code required</h2>
        <p className="mt-1 text-sm text-slate-400">
          This demo reads a real Gmail and Google Drive account, so it is not open to the public.
          The code is in the submission email.
        </p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          type="password"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoFocus
          aria-label="Access code"
          placeholder="Access code"
          className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm outline-none placeholder:text-slate-600 focus:border-amber-600"
        />
        <button
          type="submit"
          disabled={!value.trim()}
          className="rounded-lg bg-amber-600 px-5 py-2.5 text-sm font-medium text-slate-950 hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Unlock
        </button>
      </div>
    </form>
  );
}

function EmptyState({ onPick, disabled }: { onPick: (q: string) => void; disabled: boolean }) {
  return (
    <div className="flex flex-col gap-6 rounded-xl border border-slate-800 bg-slate-900/50 p-6">
      <p className="text-sm text-slate-300">
        Ask a question in plain language. Single-source questions are answered from one connector;
        cross-source questions retrieve from Gmail <em>and</em> Drive, then join the results.
      </p>
      <ExampleGroup
        label="Tier 1 · single source"
        hint="One connector answers it"
        examples={TIER1_EXAMPLES}
        onPick={onPick}
        disabled={disabled}
      />
      <ExampleGroup
        label="Tier 2 · cross-source"
        hint="Requires joining Gmail and Drive"
        examples={TIER2_EXAMPLES}
        onPick={onPick}
        disabled={disabled}
      />
    </div>
  );
}

function ExampleGroup({
  label,
  hint,
  examples,
  onPick,
  disabled,
}: {
  label: string;
  hint: string;
  examples: string[];
  onPick: (q: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">{label}</span>
        <span className="text-xs text-slate-600">{hint}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {examples.map((example) => (
          <button
            key={example}
            type="button"
            disabled={disabled}
            onClick={() => onPick(example)}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-left text-sm text-slate-300 hover:border-slate-500 hover:text-slate-100 disabled:opacity-50"
          >
            {example}
          </button>
        ))}
      </div>
    </div>
  );
}

function UserBubble({ content }: { content: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-blue-600 px-4 py-2.5 text-sm">
        {content}
      </div>
    </div>
  );
}

function AssistantBubble({ message }: { message: Message }) {
  const showThinking = message.streaming && !message.content && !message.error;

  return (
    <div className="flex flex-col gap-2">
      {message.plan && <PlanChip message={message} />}

      <div className="max-w-[92%] rounded-2xl rounded-bl-sm border border-slate-800 bg-slate-900 px-4 py-3">
        {showThinking ? (
          <ThinkingIndicator plan={message.plan} />
        ) : (
          <div className="whitespace-pre-wrap text-sm leading-relaxed text-slate-100">
            {message.content}
            {message.streaming && <span className="ml-0.5 animate-pulse text-slate-400">▌</span>}
          </div>
        )}

        {message.error && (
          <div className="mt-2 rounded-lg border border-red-900 bg-red-950/60 px-3 py-2 text-sm text-red-200">
            {message.error}
          </div>
        )}
      </div>

      {message.trace.length > 0 && <TraceDetails message={message} />}
    </div>
  );
}

function PlanChip({ message }: { message: Message }) {
  const tier = message.tier ?? message.plan?.queryType;
  const connectors = message.connectors ?? message.plan?.connectors ?? [];

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span
        className={`rounded-full px-2.5 py-1 font-semibold ${
          tier === 'tier2'
            ? 'border border-purple-700 bg-purple-950 text-purple-300'
            : 'border border-slate-700 bg-slate-900 text-slate-400'
        }`}
      >
        {tier === 'tier2' ? 'Tier 2 · cross-source' : 'Tier 1 · single source'}
      </span>
      {connectors.map((c) => (
        <span
          key={c}
          className="rounded-full border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-400"
        >
          {c}
        </span>
      ))}
      {message.plan?.planner === 'heuristic' && (
        <span className="rounded-full border border-amber-800 bg-amber-950 px-2.5 py-1 text-amber-300">
          heuristic planner
        </span>
      )}
    </div>
  );
}

function ThinkingIndicator({ plan }: { plan?: QueryPlan }) {
  return (
    <div className="flex items-center gap-2 text-sm text-slate-400">
      <span className="inline-flex gap-1">
        <Dot delay="0ms" />
        <Dot delay="150ms" />
        <Dot delay="300ms" />
      </span>
      <span>{plan ? 'Retrieving and reasoning…' : 'Planning…'}</span>
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-500"
      style={{ animationDelay: delay }}
    />
  );
}

/** [SPEC.md R-3.4] The retrieval trace — what was actually called, and what came back. */
function TraceDetails({ message }: { message: Message }) {
  const total = message.trace.reduce((sum, pass) => sum + pass.calls.length, 0);

  return (
    <details className="max-w-[92%] rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2 text-xs">
      <summary className="cursor-pointer select-none text-slate-400 hover:text-slate-200">
        Retrieval trace — {total} tool call{total === 1 ? '' : 's'}
        {message.trace.some((p) => p.pass === 2) && ' (including a dependent second pass)'}
      </summary>

      <div className="mt-3 flex flex-col gap-3">
        {message.plan?.reasoning && (
          <p className="text-slate-400">
            <span className="font-semibold text-slate-300">Routing rationale: </span>
            {message.plan.reasoning}
          </p>
        )}

        {message.trace.map((pass) => (
          <div key={pass.pass} className="flex flex-col gap-1.5">
            <div className="font-semibold text-slate-300">
              Pass {pass.pass}
              {pass.pass === 2 && ' — dependent join'}
            </div>
            {pass.calls.map((call, index) => (
              <div
                key={`${call.tool}-${index}`}
                className="rounded border border-slate-800 bg-slate-950 px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className={call.ok ? 'text-emerald-400' : 'text-red-400'}>
                    {call.ok ? '✓' : '✕'}
                  </span>
                  <code className="text-slate-200">{call.tool}</code>
                  <span className="text-slate-500">
                    {call.ok ? `${call.itemCount} result(s)` : 'failed'} · {call.latencyMs}ms
                  </span>
                </div>
                <div className="mt-0.5 text-slate-500">{call.purpose}</div>
                {call.error && <div className="mt-0.5 text-red-400">{call.error}</div>}
              </div>
            ))}
          </div>
        ))}
      </div>
    </details>
  );
}
