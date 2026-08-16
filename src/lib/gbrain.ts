/**
 * Brain storage.
 * [SPEC.md R-2.*] Persists every query, its evidence and its answer.
 *
 * WHY THIS IS AN ADAPTER AND NOT `import { Brain } from 'gbrain'`  [SPEC.md §6.1]
 * ------------------------------------------------------------------------------
 * `garrytan/gbrain` is a Bun-only agent brain backed by PGLite/Postgres. Its package entry points
 * are raw TypeScript (`"main": "src/core/index.ts"`) and its `engines` field requires Bun, so it
 * cannot be imported into a Next.js/Node runtime. It is also not published to npm — the npm
 * package named `gbrain` is an unrelated GPU ML library, and gbrain's own README explicitly warns
 * against installing it.
 *
 * So gbrain is addressed through a seam instead:
 *   - GbrainCliStore   — the real brain, driven through its CLI, when the binary is on PATH.
 *   - JsonFileStore    — gbrain-shaped records on disk. The portable default.
 *   - MemoryStore      — automatic fallback on read-only filesystems (Vercel serverless).
 *
 * Select explicitly with BRAIN_STORE=gbrain|json|memory, or leave it unset to auto-detect.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { BrainRecord, EvidenceBundle, QueryPlan } from '../types';
import { errorMessage, log } from './logger';

const execFileAsync = promisify(execFile);

export type BrainStoreKind = 'gbrain' | 'json' | 'memory';

export interface BrainStore {
  readonly kind: BrainStoreKind;
  /** Human-readable description of where data is going, surfaced in /api/health. */
  describe(): string;
  append(record: BrainRecord): Promise<void>;
  list(limit: number): Promise<BrainRecord[]>;
}

/* ------------------------------------------------------------------ */
/* JSON file store [SPEC.md R-2.4]                                     */
/* ------------------------------------------------------------------ */

/**
 * Append-only JSONL. Chosen over a single JSON array because appending to an array requires
 * read-modify-write of the whole file, which corrupts under concurrent requests; JSONL appends
 * are atomic enough for this scale.
 */
class JsonFileStore implements BrainStore {
  readonly kind = 'json' as const;

  constructor(private readonly dir: string) {}

  private get file(): string {
    return path.join(this.dir, 'queries.jsonl');
  }

  describe(): string {
    return `JSON file store at ${this.file}`;
  }

  async append(record: BrainRecord): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf-8');
  }

  async list(limit: number): Promise<BrainRecord[]> {
    try {
      const raw = await fs.readFile(this.file, 'utf-8');
      const records = raw
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => {
          try {
            return JSON.parse(line) as BrainRecord;
          } catch {
            return null;
          }
        })
        .filter((r): r is BrainRecord => r !== null);
      return records.slice(-limit).reverse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Memory store [SPEC.md R-2.5]                                        */
/* ------------------------------------------------------------------ */

/** Per-process ring buffer. Survives a request, not a cold start. Never lets storage break a query. */
class MemoryStore implements BrainStore {
  readonly kind = 'memory' as const;
  private records: BrainRecord[] = [];

  constructor(private readonly reason: string) {}

  describe(): string {
    return `In-memory store (${this.reason}) — history does not survive a restart`;
  }

  async append(record: BrainRecord): Promise<void> {
    this.records.push(record);
    if (this.records.length > 200) this.records.shift();
  }

  async list(limit: number): Promise<BrainRecord[]> {
    return this.records.slice(-limit).reverse();
  }
}

/* ------------------------------------------------------------------ */
/* Real gbrain CLI store [SPEC.md R-2.3]                               */
/* ------------------------------------------------------------------ */

/**
 * Writes each query into a real gbrain brain with `gbrain capture --file <markdown>`, which is
 * gbrain's documented ingestion command (see its README: `gbrain capture --file ./notes/today.md`).
 *
 * Reads come from the local JSONL mirror rather than `gbrain search`, because gbrain's search
 * returns ranked prose pages — good for recall, lossy for the structured plan/evidence the history
 * panel and eval harness need. Every record is therefore written twice: once as markdown into the
 * brain for semantic recall, once as JSONL for exact replay.
 */
class GbrainCliStore implements BrainStore {
  readonly kind = 'gbrain' as const;

  constructor(
    private readonly binary: string,
    private readonly mirror: JsonFileStore,
    private readonly dir: string,
  ) {}

  describe(): string {
    return `gbrain CLI (${this.binary}) + JSONL mirror at ${this.dir}`;
  }

  private markdown(record: BrainRecord): string {
    const sources = record.results.map((r) => r.source).join(', ') || 'none';
    const calls = record.results
      .flatMap((bundle) =>
        bundle.calls.map(
          (call) =>
            `- \`${call.tool}\` — ${call.purpose} → ${call.ok ? `${call.itemCount} result(s)` : `failed: ${call.error}`}`,
        ),
      )
      .join('\n');

    return [
      `# Personal Brain query — ${record.timestamp}`,
      '',
      `**Question:** ${record.query}`,
      `**Tier:** ${record.plan?.queryType ?? 'unknown'}`,
      `**Sources:** ${sources}`,
      `**Record id:** ${record.id}`,
      '',
      '## Answer',
      '',
      record.answer ?? '(no answer)',
      '',
      '## Routing rationale',
      '',
      record.reasoning,
      '',
      '## Retrieval trace',
      '',
      calls || '(no tool calls)',
      '',
    ].join('\n');
  }

  async append(record: BrainRecord): Promise<void> {
    // Mirror first: the JSONL record is what the history panel and evals read back.
    await this.mirror.append(record).catch((error) => {
      log.warn('BRAIN', `mirror write failed: ${errorMessage(error)}`);
    });

    const capturePath = path.join(this.dir, 'captures', `pb-query-${record.id}.md`);

    try {
      await fs.mkdir(path.dirname(capturePath), { recursive: true });
      await fs.writeFile(capturePath, this.markdown(record), 'utf-8');
      await execFileAsync(this.binary, ['capture', '--file', capturePath], { timeout: 20_000 });
      log.info('BRAIN', `captured ${record.id} into gbrain`);
    } catch (error) {
      // Never fail a user request because persistence failed. [SPEC.md R-2.5]
      log.warn('BRAIN', `gbrain capture failed, JSONL mirror retained: ${errorMessage(error)}`);
    }
  }

  async list(limit: number): Promise<BrainRecord[]> {
    return this.mirror.list(limit);
  }
}

/* ------------------------------------------------------------------ */
/* Store selection                                                     */
/* ------------------------------------------------------------------ */

function storageDir(): string {
  return path.resolve(process.env.GBRAIN_STORAGE_PATH?.trim() || './brain-data');
}

async function findGbrainBinary(): Promise<string | null> {
  const configured = process.env.GBRAIN_BIN?.trim();
  const candidate = configured || 'gbrain';
  try {
    await execFileAsync(candidate, ['--version'], { timeout: 5_000 });
    return candidate;
  } catch {
    return null;
  }
}

/** True when the filesystem is writable — false on Vercel's serverless runtime outside /tmp. */
async function canWrite(dir: string): Promise<boolean> {
  try {
    await fs.mkdir(dir, { recursive: true });
    const probe = path.join(dir, '.write-probe');
    await fs.writeFile(probe, 'ok', 'utf-8');
    await fs.unlink(probe).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

let storePromise: Promise<BrainStore> | null = null;

async function createStore(): Promise<BrainStore> {
  const requested = (process.env.BRAIN_STORE?.trim() || 'auto') as BrainStoreKind | 'auto';
  const dir = storageDir();

  if (requested === 'memory') return new MemoryStore('BRAIN_STORE=memory');

  const writable = await canWrite(dir);

  if (requested === 'json') {
    if (!writable) return new MemoryStore(`${dir} is not writable`);
    return new JsonFileStore(dir);
  }

  const binary = requested === 'gbrain' || requested === 'auto' ? await findGbrainBinary() : null;

  if (binary && writable) {
    log.info('BRAIN', `using real gbrain CLI at "${binary}"`);
    return new GbrainCliStore(binary, new JsonFileStore(dir), dir);
  }

  if (requested === 'gbrain' && !binary) {
    log.warn(
      'BRAIN',
      'BRAIN_STORE=gbrain but the gbrain binary was not found. Install it with ' +
        '`bun install -g github:garrytan/gbrain` (NOT npm). Falling back.',
    );
  }

  if (!writable) return new MemoryStore(`${dir} is not writable`);
  return new JsonFileStore(dir);
}

export function getBrainStore(): Promise<BrainStore> {
  if (!storePromise) storePromise = createStore();
  return storePromise;
}

/* ------------------------------------------------------------------ */
/* Public API [SPEC.md R-2.1, R-2.6]                                   */
/* ------------------------------------------------------------------ */

export class PersonalBrainStorage {
  /** Persist one completed query. Never throws — storage must not break answering. */
  async storeQuery(input: {
    question: string;
    plan: QueryPlan;
    evidence: EvidenceBundle[];
    answer: string;
  }): Promise<BrainRecord> {
    const record: BrainRecord = {
      id: randomUUID(),
      source: 'personal-brain',
      query: input.question,
      results: input.evidence,
      timestamp: new Date().toISOString(),
      reasoning: input.plan.reasoning,
      plan: input.plan,
      answer: input.answer,
    };

    try {
      const store = await getBrainStore();
      await store.append(record);
      log.info('BRAIN', `stored query ${record.id} via ${store.kind}`);
    } catch (error) {
      log.error('BRAIN', `failed to store query: ${errorMessage(error)}`);
    }

    return record;
  }

  /** [SPEC.md R-2.6] Recent queries, newest first. */
  async getHistory(limit = 10): Promise<BrainRecord[]> {
    try {
      const store = await getBrainStore();
      return await store.list(limit);
    } catch (error) {
      log.error('BRAIN', `failed to read history: ${errorMessage(error)}`);
      return [];
    }
  }

  /**
   * [SPEC.md R-2.6] Similar past questions, ranked by token overlap.
   *
   * Deliberately lexical rather than embedding-based: this exists to spot repeated eval queries
   * and to debug regressions, not to do semantic retrieval. Adding an embedding call here would
   * cost latency on every request for no benefit to the answer.
   */
  async findSimilarQueries(question: string, limit = 5): Promise<Array<BrainRecord & { score: number }>> {
    const history = await this.getHistory(200);
    const wanted = tokenSet(question);
    if (wanted.size === 0) return [];

    return history
      .map((record) => {
        const other = tokenSet(record.query);
        let shared = 0;
        wanted.forEach((token) => {
          if (other.has(token)) shared += 1;
        });
        const union = new Set([...Array.from(wanted), ...Array.from(other)]).size;
        return { ...record, score: union === 0 ? 0 : shared / union };
      })
      .filter((record) => record.score > 0.15)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

function tokenSet(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 2),
  );
}

export const brainStorage = new PersonalBrainStorage();
