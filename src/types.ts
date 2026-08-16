/**
 * Shared domain types.
 * [SPEC.md §4] Interfaces — QueryPlan (R-4.3), BrainRecord (R-2.1), evidence shapes.
 */

export type ConnectorName = 'gmail' | 'drive' | 'slack';

export const ALL_CONNECTORS: ConnectorName[] = ['gmail', 'drive', 'slack'];

/**
 * A single connector operation the planner decided to run, with concrete arguments.
 * [SPEC.md R-1.4] Tool calls are structured, never ad-hoc string matching.
 */
export interface PlannedToolCall {
  connector: ConnectorName;
  /** Tool name from the connector's structured definitions, e.g. `gmail_search`. */
  tool: string;
  args: Record<string, unknown>;
  /** Why the planner issued this call. Surfaced in the UI and stored for traceability. */
  purpose: string;
}

/** Outcome of executing one PlannedToolCall. Failures are values, not exceptions. [SPEC.md R-1.5] */
export interface ToolResult extends PlannedToolCall {
  ok: boolean;
  data: unknown;
  error?: string;
  itemCount: number;
  latencyMs: number;
}

/** All results retrieved from one source, grouped for the reasoning prompt. */
export interface EvidenceBundle {
  source: ConnectorName;
  calls: ToolResult[];
}

/** [SPEC.md §4.1] R-4.3 — the router's decision, including its justification. */
export interface QueryPlan {
  queryType: 'tier1' | 'tier2';
  connectors: ConnectorName[];
  toolCalls: PlannedToolCall[];
  /** Required: why this tier and these connectors. Traceability, not decoration. */
  reasoning: string;
  planner: 'llm' | 'heuristic';
}

/** [SPEC.md §4.2] R-2.1 — the gbrain record shape. */
export interface BrainRecord {
  id: string;
  source: ConnectorName | 'personal-brain';
  query: string;
  results: EvidenceBundle[];
  timestamp: string;
  reasoning: string;
  plan?: QueryPlan;
  answer?: string;
}

/** Legacy alias retained for the reasoning-layer signature described in the assignment spec. */
export interface SourceContext {
  source: string;
  data: unknown;
}
