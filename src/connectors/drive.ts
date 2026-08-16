/**
 * Google Drive connector.
 * [SPEC.md R-1.2] File search, metadata + content preview, folder listing.
 * [SPEC.md R-1.4] Every operation is exposed as a structured tool definition.
 */

import { google, type drive_v3 } from 'googleapis';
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
  type DriveTool,
} from './types';
import { errorMessage, log } from '../lib/logger';

/* ------------------------------------------------------------------ */
/* Result shapes                                                       */
/* ------------------------------------------------------------------ */

export interface DriveFileSummary {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  createdTime: string;
  webViewLink: string;
  owners: string[];
  size: number | null;
}

export interface DriveFileDetail extends DriveFileSummary {
  description: string;
  /** First `contentLimit` characters of extracted text, or '' when not extractable. */
  content: string;
  contentAvailable: boolean;
  contentNote: string;
}

const FILE_FIELDS = 'id,name,mimeType,modifiedTime,createdTime,webViewLink,owners(displayName,emailAddress),size';

/** Google-native docs must be exported rather than downloaded. */
const GOOGLE_EXPORT_TYPES: Record<string, string> = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
};

/** Types safe to download directly as text. */
const PLAIN_TEXT_TYPES = /^(text\/|application\/(json|xml|rtf|x-yaml)|application\/javascript)/;

/* ------------------------------------------------------------------ */
/* Tool definitions [SPEC.md R-1.4]                                    */
/* ------------------------------------------------------------------ */

export const DRIVE_TOOLS: DriveTool[] = [
  {
    name: 'drive_search',
    connector: 'drive',
    description:
      'Search the user\'s Google Drive for files by name and full-text content. Pass keywords ' +
      'only (e.g. "contract draft"), NOT the raw user question and NOT Drive query syntax — the ' +
      'connector builds the query expression. Omit "query" entirely to list the most recently ' +
      'modified files, which is the right call for broad questions with no specific keyword. ' +
      'Returns file metadata including id and name; the name is what you feed to ' +
      'gmail_searchWithAttachment for cross-source joins.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional keywords to match against file names and contents, e.g. "take-home submission". Omit to list recent files.',
        },
        mimeType: {
          type: 'string',
          description:
            'Optional exact MIME type filter, e.g. application/pdf or application/vnd.google-apps.document.',
        },
        maxResults: {
          type: 'integer',
          description: 'Maximum files to return (1-25). Defaults to 10.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'drive_getFile',
    connector: 'drive',
    description:
      'Fetch full metadata for one Drive file plus a text preview of its contents (Google Docs, ' +
      'Sheets, Slides and plain-text formats). Use when the answer depends on what a document says.',
    parameters: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'The file id returned by drive_search.' },
        contentLimit: {
          type: 'integer',
          description: 'Maximum characters of content to return (default 1000, max 8000).',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'drive_listInFolder',
    connector: 'drive',
    description:
      'List files directly inside a Drive folder. Use when the user refers to a folder by name ' +
      'and you have already located that folder with drive_search.',
    parameters: {
      type: 'object',
      properties: {
        folderId: { type: 'string', description: 'The folder id returned by drive_search.' },
        maxResults: {
          type: 'integer',
          description: 'Maximum files to return (1-50). Defaults to 20.',
        },
      },
      required: ['folderId'],
      additionalProperties: false,
    },
  },
];

/* ------------------------------------------------------------------ */
/* Query building                                                      */
/* ------------------------------------------------------------------ */

/**
 * Escape a value for interpolation into a Drive `q` expression.
 *
 * Drive query literals are single-quoted; an unescaped apostrophe (common in filenames like
 * "Priya's contract") terminates the literal early and produces a 400. The original scaffold
 * interpolated raw user input directly, which broke on any apostrophe and let the user's text
 * alter the query structure.
 */
function escapeDriveLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Build the Drive `q` expression.
 *
 * An absent or empty `keywords` is a legitimate request, not an error: broad questions
 * ("have I emailed anything that's also in my Drive?") have no keyword to search on, and the
 * correct behaviour is to list recent files rather than reject the call. Results are ordered by
 * modifiedTime desc by the caller, so an unfiltered query returns the most recent files.
 */
function buildSearchQuery(keywords: string | undefined, mimeType?: string): string {
  const clauses = ['trashed = false'];
  const term = keywords?.trim();
  if (term) {
    const escaped = escapeDriveLiteral(term);
    clauses.unshift(`(name contains '${escaped}' or fullText contains '${escaped}')`);
  }
  if (mimeType) clauses.push(`mimeType = '${escapeDriveLiteral(mimeType)}'`);
  return clauses.join(' and ');
}

function toSummary(file: drive_v3.Schema$File): DriveFileSummary {
  return {
    id: file.id ?? '',
    name: file.name ?? '(unnamed)',
    mimeType: file.mimeType ?? '',
    modifiedTime: file.modifiedTime ?? '',
    createdTime: file.createdTime ?? '',
    webViewLink: file.webViewLink ?? '',
    owners: (file.owners ?? []).map((o) => o.emailAddress || o.displayName || '').filter(Boolean),
    size: file.size ? Number(file.size) : null,
  };
}

/* ------------------------------------------------------------------ */
/* Connector                                                           */
/* ------------------------------------------------------------------ */

export class DriveConnector implements Connector {
  readonly name = 'drive' as const;
  readonly tools = DRIVE_TOOLS;

  private client: drive_v3.Drive | null = null;

  isConfigured(): boolean {
    return isGoogleConfigured();
  }

  missingConfig(): string[] {
    return missingGoogleConfig();
  }

  private api(): drive_v3.Drive {
    if (!this.client) {
      this.client = google.drive({ version: 'v3', auth: getGoogleAuth() });
    }
    return this.client;
  }

  /** [SPEC.md R-1.2] Search by name and full text; omit `query` to list recent files. */
  async search(query?: string, mimeType?: string, maxResults = 10): Promise<DriveFileSummary[]> {
    const res = await this.api().files.list({
      q: buildSearchQuery(query, mimeType),
      fields: `files(${FILE_FIELDS})`,
      pageSize: Math.min(Math.max(maxResults, 1), 25),
      orderBy: 'modifiedTime desc',
      spaces: 'drive',
    });

    const files = (res.data.files ?? []).map(toSummary);
    log.info('DRIVE', `search "${query || '(recent files)'}" -> ${files.length} files`);
    return files;
  }

  /** [SPEC.md R-1.2] Metadata plus a text preview. */
  async getFile(fileId: string, contentLimit = 1000): Promise<DriveFileDetail> {
    const res = await this.api().files.get({
      fileId,
      fields: `${FILE_FIELDS},description`,
    });

    const file = res.data;
    const summary = toSummary(file);
    const limit = Math.min(Math.max(contentLimit, 1), 8000);
    const { content, note } = await this.extractContent(fileId, file.mimeType ?? '', limit);

    log.info('DRIVE', `getFile ${fileId} (${summary.name}) content=${content.length} chars`);

    return {
      ...summary,
      description: file.description ?? '',
      content,
      contentAvailable: content.length > 0,
      contentNote: note,
    };
  }

  /** [SPEC.md R-1.2] Direct children of a folder. */
  async listInFolder(folderId: string, maxResults = 20): Promise<DriveFileSummary[]> {
    const res = await this.api().files.list({
      q: `'${escapeDriveLiteral(folderId)}' in parents and trashed = false`,
      fields: `files(${FILE_FIELDS})`,
      pageSize: Math.min(Math.max(maxResults, 1), 50),
      orderBy: 'modifiedTime desc',
    });

    const files = (res.data.files ?? []).map(toSummary);
    log.info('DRIVE', `listInFolder ${folderId} -> ${files.length} files`);
    return files;
  }

  /**
   * Text extraction, branching on how Drive exposes the bytes:
   * Google-native docs must be exported to a text MIME type; plain-text files can be downloaded
   * with alt=media; binary formats (PDF, images) have no text route through the Drive API and are
   * reported as unavailable rather than silently returned empty. [SPEC.md R-5.2]
   */
  private async extractContent(
    fileId: string,
    mimeType: string,
    limit: number,
  ): Promise<{ content: string; note: string }> {
    try {
      const exportType = GOOGLE_EXPORT_TYPES[mimeType];
      if (exportType) {
        const res = await this.api().files.export(
          { fileId, mimeType: exportType },
          { responseType: 'text' },
        );
        return { content: truncate(String(res.data ?? ''), limit), note: `exported as ${exportType}` };
      }

      if (PLAIN_TEXT_TYPES.test(mimeType)) {
        const res = await this.api().files.get(
          { fileId, alt: 'media' },
          { responseType: 'text' },
        );
        return { content: truncate(String(res.data ?? ''), limit), note: 'downloaded as text' };
      }

      return {
        content: '',
        note: `no text extraction available for ${mimeType || 'unknown type'}; metadata only`,
      };
    } catch (error) {
      log.warn('DRIVE', `content extraction failed for ${fileId}`, errorMessage(error));
      return { content: '', note: `content extraction failed: ${errorMessage(error)}` };
    }
  }

  async execute(tool: string, args: Record<string, unknown>): Promise<unknown> {
    switch (tool) {
      case 'drive_search':
        return this.search(
          optionalString(args, 'query'),
          optionalString(args, 'mimeType'),
          optionalNumber(args, 'maxResults', 10, 25),
        );
      case 'drive_getFile':
        return this.getFile(
          requireString(args, 'fileId', tool),
          optionalNumber(args, 'contentLimit', 1000, 8000),
        );
      case 'drive_listInFolder':
        return this.listInFolder(
          requireString(args, 'folderId', tool),
          optionalNumber(args, 'maxResults', 20, 50),
        );
      default:
        throw new Error(`Unknown Drive tool: ${tool}`);
    }
  }
}

function truncate(value: string, limit: number): string {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}\n…[truncated]` : trimmed;
}
