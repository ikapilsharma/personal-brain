/**
 * Connector registry — the single dispatch point for every tool call.
 * [SPEC.md R-1.4] Exposes the union of all structured tool definitions to the planner.
 * [SPEC.md R-1.5] Turns connector failures into typed results so one bad source never fails a request.
 */

import { GmailConnector } from './gmail';
import { DriveConnector } from './drive';
import { SlackConnector } from './slack';
import type { Connector, ToolDefinition } from './types';
import type { ConnectorName, PlannedToolCall, ToolResult } from '../types';
import { errorMessage, log } from '../lib/logger';

const connectors: Record<ConnectorName, Connector> = {
  gmail: new GmailConnector(),
  drive: new DriveConnector(),
  slack: new SlackConnector(),
};

export function getConnector(name: ConnectorName): Connector {
  return connectors[name];
}

/** Connectors whose credentials are present. Slack is normally absent. [SPEC.md R-1.3] */
export function availableConnectors(): ConnectorName[] {
  return (Object.keys(connectors) as ConnectorName[]).filter((name) =>
    connectors[name].isConfigured(),
  );
}

export interface ConnectorStatus {
  name: ConnectorName;
  configured: boolean;
  missing: string[];
  toolCount: number;
}

/** Reported by /api/health and rendered in the UI so a demo shows what is actually wired up. */
export function connectorStatuses(): ConnectorStatus[] {
  return (Object.keys(connectors) as ConnectorName[]).map((name) => ({
    name,
    configured: connectors[name].isConfigured(),
    missing: connectors[name].missingConfig(),
    toolCount: connectors[name].tools.length,
  }));
}

/** Tool definitions for the connectors that can actually run. Fed to the planner. */
export function availableToolDefinitions(): ToolDefinition[] {
  return availableConnectors().flatMap((name) => connectors[name].tools);
}

/** Every tool definition regardless of configuration — used by docs and eval assertions. */
export function allToolDefinitions(): ToolDefinition[] {
  return (Object.keys(connectors) as ConnectorName[]).flatMap((name) => connectors[name].tools);
}

function countItems(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (Array.isArray(record.messages)) return record.messages.length;
    return 1;
  }
  return data === undefined || data === null ? 0 : 1;
}

/**
 * Execute one planned tool call. Never throws.
 * A failure becomes `{ ok: false, error }`, which the reasoning prompt renders as
 * "this source was unavailable" — distinct from "this source returned nothing",
 * a distinction that matters for [SPEC.md R-5.5].
 */
export async function executeToolCall(call: PlannedToolCall): Promise<ToolResult> {
  const started = Date.now();
  const connector = connectors[call.connector];

  const base = { ...call, latencyMs: 0, itemCount: 0 };

  if (!connector) {
    return { ...base, ok: false, data: null, error: `Unknown connector: ${call.connector}` };
  }

  if (!connector.isConfigured()) {
    return {
      ...base,
      ok: false,
      data: null,
      error: `${call.connector} is not configured (missing: ${connector.missingConfig().join(', ')})`,
    };
  }

  try {
    const data = await connector.execute(call.tool, call.args);
    const latencyMs = Date.now() - started;
    log.info('REGISTRY', `${call.tool} ok in ${latencyMs}ms`);
    return { ...call, ok: true, data, itemCount: countItems(data), latencyMs };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const message = errorMessage(error);
    log.warn('REGISTRY', `${call.tool} failed in ${latencyMs}ms: ${message}`);
    return { ...call, ok: false, data: null, error: message, itemCount: 0, latencyMs };
  }
}

/** Execute a batch concurrently. Independent calls should not serialise. */
export async function executeToolCalls(calls: PlannedToolCall[]): Promise<ToolResult[]> {
  return Promise.all(calls.map(executeToolCall));
}
