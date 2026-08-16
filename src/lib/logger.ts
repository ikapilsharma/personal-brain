/**
 * Tagged logging, `[Tag] message` format.
 * Keeps server logs greppable per subsystem during a demo.
 */

type Tag = 'ASK' | 'ROUTER' | 'GMAIL' | 'DRIVE' | 'SLACK' | 'BRAIN' | 'REASON' | 'EVAL' | 'REGISTRY';

function emit(level: 'log' | 'warn' | 'error', tag: Tag, message: string, meta?: unknown) {
  const line = `[${tag}] ${message}`;
  if (meta === undefined) console[level](line);
  else console[level](line, meta);
}

export const log = {
  info: (tag: Tag, message: string, meta?: unknown) => emit('log', tag, message, meta),
  warn: (tag: Tag, message: string, meta?: unknown) => emit('warn', tag, message, meta),
  error: (tag: Tag, message: string, meta?: unknown) => emit('error', tag, message, meta),
};

/** Normalise anything thrown into a readable string. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
