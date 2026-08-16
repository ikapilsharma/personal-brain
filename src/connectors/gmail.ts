/**
 * Gmail connector.
 * [SPEC.md R-1.1] Message search, full-thread retrieval, attachment listing.
 * [SPEC.md R-1.4] Every operation is exposed as a structured tool definition.
 */

import { google, type gmail_v1 } from 'googleapis';
import {
  getGoogleAuth,
  isGoogleConfigured,
  missingGoogleConfig,
} from './googleAuth';
import {
  optionalNumber,
  optionalString,
  requireString,
  type Connector,
  type GmailTool,
} from './types';
import { log } from '../lib/logger';

/* ------------------------------------------------------------------ */
/* Result shapes                                                       */
/* ------------------------------------------------------------------ */

export interface GmailMessageSummary {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  snippet: string;
  hasAttachments: boolean;
  attachmentNames: string[];
}

export interface GmailThreadMessage {
  id: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  body: string;
}

export interface GmailThread {
  threadId: string;
  subject: string;
  participants: string[];
  messageCount: number;
  messages: GmailThreadMessage[];
}

export interface GmailAttachment {
  messageId: string;
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

/* ------------------------------------------------------------------ */
/* Tool definitions [SPEC.md R-1.4]                                    */
/* ------------------------------------------------------------------ */

export const GMAIL_TOOLS: GmailTool[] = [
  {
    name: 'gmail_search',
    connector: 'gmail',
    description:
      'Search the user\'s Gmail using native Gmail search syntax. Supports operators such as ' +
      'from:, to:, subject:, has:attachment, filename:, after:YYYY/MM/DD, before:YYYY/MM/DD, ' +
      'is:unread, and quoted phrases. Omit "query" to list the most recent inbox messages, which ' +
      'is the right call for broad questions with no specific search term. Use this first to ' +
      'locate relevant messages. Returns message summaries including threadId, which is required ' +
      'by gmail_getThread.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional Gmail search expression, NOT the raw user question. Example: from:priya has:attachment filename:contract. Omit to list recent inbox mail.',
        },
        maxResults: {
          type: 'integer',
          description: 'Maximum messages to return (1-25). Defaults to 10.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'gmail_getThread',
    connector: 'gmail',
    description:
      'Fetch every message in a Gmail thread with full bodies and sender info. Use this to ' +
      'determine whether someone REPLIED to a message, and what they said.',
    parameters: {
      type: 'object',
      properties: {
        threadId: {
          type: 'string',
          description: 'The threadId returned by gmail_search.',
        },
      },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'gmail_getAttachments',
    connector: 'gmail',
    description:
      'List the attachments carried by a specific Gmail message (filename, MIME type, size). ' +
      'Use this to confirm that a particular document was actually sent.',
    parameters: {
      type: 'object',
      properties: {
        messageId: {
          type: 'string',
          description: 'The message id returned by gmail_search.',
        },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'gmail_searchWithAttachment',
    connector: 'gmail',
    description:
      'Find messages that carried a specific file as an attachment. This is the primary Tier 2 ' +
      'join tool: pass a filename discovered in Google Drive to find the email that sent it. ' +
      'The file extension is stripped automatically before matching.',
    parameters: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Attachment filename to match, e.g. "Contract Draft v2.pdf".',
        },
        query: {
          type: 'string',
          description:
            'Optional extra Gmail search terms to narrow the match, e.g. to:priya@example.com',
        },
      },
      required: ['filename'],
      additionalProperties: false,
    },
  },
];

/* ------------------------------------------------------------------ */
/* MIME helpers                                                        */
/* ------------------------------------------------------------------ */

function header(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  const match = headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return match?.value ?? '';
}

/** Gmail returns base64url; normalise before decoding. */
function decodeBody(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Walk the MIME tree collecting text. The original implementation only looked one level deep,
 * which returns an empty body for the very common `multipart/mixed > multipart/alternative`
 * layout produced by Gmail when an attachment is present — exactly the Tier 2 case.
 */
function collectText(part: gmail_v1.Schema$MessagePart | undefined, out: { plain: string[]; html: string[] }) {
  if (!part) return;
  const mime = part.mimeType ?? '';
  const data = part.body?.data;

  if (data && !part.filename) {
    if (mime === 'text/plain') out.plain.push(decodeBody(data));
    else if (mime === 'text/html') out.html.push(decodeBody(data));
  }

  for (const child of part.parts ?? []) collectText(child, out);
}

function extractBody(message: gmail_v1.Schema$Message, maxChars = 4000): string {
  const out = { plain: [] as string[], html: [] as string[] };
  collectText(message.payload, out);

  const text = out.plain.length > 0 ? out.plain.join('\n') : stripHtml(out.html.join('\n'));
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (cleaned.length === 0) return message.snippet ?? '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}\n…[truncated]` : cleaned;
}

/** Recursively collect attachment parts (filename present and an attachmentId assigned). */
function collectAttachments(
  part: gmail_v1.Schema$MessagePart | undefined,
  messageId: string,
  out: GmailAttachment[],
) {
  if (!part) return;
  if (part.filename && part.filename.trim() !== '' && part.body?.attachmentId) {
    out.push({
      messageId,
      attachmentId: part.body.attachmentId,
      filename: part.filename,
      mimeType: part.mimeType ?? 'application/octet-stream',
      size: part.body.size ?? 0,
    });
  }
  for (const child of part.parts ?? []) collectAttachments(child, messageId, out);
}

/* ------------------------------------------------------------------ */
/* Connector                                                           */
/* ------------------------------------------------------------------ */

export class GmailConnector implements Connector {
  readonly name = 'gmail' as const;
  readonly tools = GMAIL_TOOLS;

  private client: gmail_v1.Gmail | null = null;

  isConfigured(): boolean {
    return isGoogleConfigured();
  }

  missingConfig(): string[] {
    return missingGoogleConfig();
  }

  private api(): gmail_v1.Gmail {
    if (!this.client) {
      this.client = google.gmail({ version: 'v1', auth: getGoogleAuth() });
    }
    return this.client;
  }

  /**
   * [SPEC.md R-1.1] Search messages.
   *
   * The `q` value is passed through verbatim — googleapis performs URL encoding itself, so
   * pre-encoding it (as the original scaffold did) sends a literal `%20`-laden string to Gmail
   * and reliably returns zero results.
   *
   * An empty query falls back to `in:inbox` rather than erroring: broad questions have no search
   * term, and listing recent mail is the useful interpretation.
   */
  async search(query?: string, maxResults = 10): Promise<GmailMessageSummary[]> {
    const effectiveQuery = query?.trim() || 'in:inbox';
    const list = await this.api().users.messages.list({
      userId: 'me',
      q: effectiveQuery,
      maxResults: Math.min(Math.max(maxResults, 1), 25),
    });

    const ids = (list.data.messages ?? []).map((m) => m.id).filter((id): id is string => !!id);
    if (ids.length === 0) {
      log.info('GMAIL', `search "${effectiveQuery}" -> 0 messages`);
      return [];
    }

    // metadata format keeps the payload small; we only need headers for a summary.
    const details = await Promise.all(
      ids.map((id) =>
        this.api()
          .users.messages.get({
            userId: 'me',
            id,
            format: 'metadata',
            metadataHeaders: ['Subject', 'From', 'To', 'Date'],
          })
          .then((r) => r.data)
          .catch(() => null),
      ),
    );

    const results: GmailMessageSummary[] = [];
    for (const message of details) {
      if (!message) continue;
      const headers = message.payload?.headers ?? undefined;
      const attachmentNames = filenamesFromPayload(message.payload);
      results.push({
        id: message.id ?? '',
        threadId: message.threadId ?? '',
        subject: header(headers, 'Subject') || '(no subject)',
        from: header(headers, 'From'),
        to: header(headers, 'To'),
        date: header(headers, 'Date'),
        snippet: message.snippet ?? '',
        hasAttachments: attachmentNames.length > 0,
        attachmentNames,
      });
    }

    log.info('GMAIL', `search "${effectiveQuery}" -> ${results.length} messages`);
    return results;
  }

  /** [SPEC.md R-1.1] Full conversation, used to detect replies in Tier 2 queries. */
  async getThread(threadId: string): Promise<GmailThread> {
    const res = await this.api().users.threads.get({
      userId: 'me',
      id: threadId,
      format: 'full',
    });

    const messages = res.data.messages ?? [];
    const participants = new Set<string>();

    const formatted: GmailThreadMessage[] = messages.map((message) => {
      const headers = message.payload?.headers ?? undefined;
      const from = header(headers, 'From');
      const to = header(headers, 'To');
      if (from) participants.add(from);
      if (to) participants.add(to);
      return {
        id: message.id ?? '',
        subject: header(headers, 'Subject') || '(no subject)',
        from,
        to,
        date: header(headers, 'Date'),
        body: extractBody(message),
      };
    });

    log.info('GMAIL', `thread ${threadId} -> ${formatted.length} messages`);

    return {
      threadId,
      subject: formatted[0]?.subject ?? '(no subject)',
      participants: Array.from(participants),
      messageCount: formatted.length,
      messages: formatted,
    };
  }

  /** [SPEC.md R-1.1] Attachment metadata for a message. */
  async getAttachments(messageId: string): Promise<GmailAttachment[]> {
    const res = await this.api().users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'full',
    });
    const out: GmailAttachment[] = [];
    collectAttachments(res.data.payload, messageId, out);
    log.info('GMAIL', `attachments for ${messageId} -> ${out.length}`);
    return out;
  }

  /**
   * Convenience join used by Tier 2 flows: find messages that carried a specific file.
   * Gmail's `filename:` operator matches attachment names directly.
   */
  async searchWithAttachment(query: string, filename: string): Promise<GmailMessageSummary[]> {
    const stem = filename.replace(/\.[^.]+$/, '');
    return this.search(`${query} has:attachment filename:${JSON.stringify(stem)}`.trim());
  }

  async execute(tool: string, args: Record<string, unknown>): Promise<unknown> {
    switch (tool) {
      case 'gmail_search':
        return this.search(
          optionalString(args, 'query'),
          optionalNumber(args, 'maxResults', 10, 25),
        );
      case 'gmail_getThread':
        return this.getThread(requireString(args, 'threadId', tool));
      case 'gmail_getAttachments':
        return this.getAttachments(requireString(args, 'messageId', tool));
      case 'gmail_searchWithAttachment':
        return this.searchWithAttachment(
          optionalString(args, 'query') ?? '',
          requireString(args, 'filename', tool),
        );
      default:
        throw new Error(`Unknown Gmail tool: ${tool}`);
    }
  }
}

/**
 * Lenient filename collector for search summaries.
 *
 * Separate from `collectAttachments` on purpose: `format: 'metadata'` returns the MIME part tree
 * with filenames but WITHOUT `body.attachmentId`, so the strict collector would report zero
 * attachments for every search hit. Summaries only need names, so names are all we require here.
 */
function filenamesFromPayload(payload: gmail_v1.Schema$MessagePart | undefined): string[] {
  const names: string[] = [];
  const walk = (part: gmail_v1.Schema$MessagePart | undefined) => {
    if (!part) return;
    if (part.filename && part.filename.trim() !== '') names.push(part.filename);
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return names;
}
