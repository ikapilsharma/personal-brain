/**
 * Structured tool definitions shared by every connector.
 * [SPEC.md R-1.4 / R-6.1] Each connector operation is declared with a name, a description and a
 * JSON Schema parameter contract, so the planner selects operations by function-calling rather
 * than by keyword guessing.
 */

import type { ConnectorName } from '../types';

/** Minimal JSON Schema subset accepted by OpenAI's function-calling `parameters` field. */
export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean';
  description: string;
  enum?: string[];
  default?: unknown;
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required: string[];
  additionalProperties: false;
}

export interface ToolDefinition {
  /** Globally unique, `<connector>_<operation>`. */
  name: string;
  connector: ConnectorName;
  /** Written for the planner model — states when to use the tool, not just what it does. */
  description: string;
  parameters: JsonSchemaObject;
}

/**
 * Named tool unions from the assignment spec, kept as explicit types so the tool surface of each
 * connector is checked at compile time rather than trusted by convention.
 */
export type GmailToolName =
  | 'gmail_search'
  | 'gmail_getThread'
  | 'gmail_getAttachments'
  | 'gmail_searchWithAttachment';
export type DriveToolName = 'drive_search' | 'drive_getFile' | 'drive_listInFolder';
export type SlackToolName = 'slack_search' | 'slack_getMessages' | 'slack_getThreadReplies';

export interface GmailTool extends ToolDefinition {
  name: GmailToolName;
  connector: 'gmail';
}

export interface DriveTool extends ToolDefinition {
  name: DriveToolName;
  connector: 'drive';
}

export interface SlackTool extends ToolDefinition {
  name: SlackToolName;
  connector: 'slack';
}

/**
 * Uniform connector contract. The registry only ever talks to this interface,
 * which is what lets Slack be genuinely optional. [SPEC.md R-1.3, R-1.5]
 */
export interface Connector {
  readonly name: ConnectorName;
  readonly tools: ToolDefinition[];
  /** True when every required environment variable is present. */
  isConfigured(): boolean;
  /** Names of the env vars that are missing, for actionable error messages. */
  missingConfig(): string[];
  /** Dispatch a tool by name. Throws on unknown tool or invalid args; the registry catches. */
  execute(tool: string, args: Record<string, unknown>): Promise<unknown>;
}

/* ------------------------------------------------------------------ */
/* Argument coercion helpers                                           */
/* ------------------------------------------------------------------ */

/**
 * The planner is an LLM, so arguments arrive loosely typed. These helpers validate at the
 * connector boundary so a malformed plan produces a clear error instead of a confusing API fault.
 */

export function requireString(
  args: Record<string, unknown>,
  key: string,
  toolName: string,
): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${toolName}: argument "${key}" must be a non-empty string`);
  }
  return value.trim();
}

export function optionalString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value.trim();
}

export function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  max: number,
): number {
  const value = args[key];
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}
