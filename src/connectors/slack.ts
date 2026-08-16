/**
 * Slack connector — optional third source.
 * [SPEC.md R-1.3] When SLACK_BOT_TOKEN is absent this connector reports itself unconfigured and
 * the registry routes around it. Nothing in the Gmail/Drive path depends on Slack being present.
 */

import { WebClient } from '@slack/web-api';
import {
  optionalNumber,
  optionalString,
  requireString,
  type Connector,
  type SlackTool,
} from './types';
import { errorMessage, log } from '../lib/logger';

export interface SlackMessage {
  ts: string;
  channel: string;
  channelName: string;
  user: string;
  userName: string;
  text: string;
  permalink: string;
  threadTs: string | null;
  replyCount: number;
}

export const SLACK_TOOLS: SlackTool[] = [
  {
    name: 'slack_search',
    connector: 'slack',
    description:
      'Search Slack messages across channels the bot can see. Supports Slack search modifiers ' +
      'such as from:@user, in:#channel, has:link and after:YYYY-MM-DD. Requires a user token; ' +
      'with a bot token this returns an explanatory error rather than results.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Slack search expression, e.g. from:@priya contract' },
        maxResults: { type: 'integer', description: 'Maximum messages to return (1-20). Default 10.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'slack_getMessages',
    connector: 'slack',
    description:
      'Read recent messages from one Slack channel. Accepts a channel id (C…) or a channel name ' +
      'such as "#general". Use when the user names a specific channel.',
    parameters: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel id (C0123…) or name (#general).' },
        limit: { type: 'integer', description: 'Number of messages to read (1-50). Default 20.' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
  },
  {
    name: 'slack_getThreadReplies',
    connector: 'slack',
    description: 'Fetch all replies in a Slack thread, to determine whether someone responded.',
    parameters: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel id containing the thread.' },
        threadTs: { type: 'string', description: 'The parent message ts value.' },
      },
      required: ['channel', 'threadTs'],
      additionalProperties: false,
    },
  },
];

export class SlackConnector implements Connector {
  readonly name = 'slack' as const;
  readonly tools = SLACK_TOOLS;

  private client: WebClient | null = null;
  private userCache = new Map<string, string>();
  private channelCache = new Map<string, string>();

  isConfigured(): boolean {
    return !!process.env.SLACK_BOT_TOKEN?.trim();
  }

  missingConfig(): string[] {
    return this.isConfigured() ? [] : ['SLACK_BOT_TOKEN'];
  }

  private api(): WebClient {
    if (!this.isConfigured()) {
      throw new Error('Slack is not configured: SLACK_BOT_TOKEN is missing.');
    }
    if (!this.client) {
      this.client = new WebClient(process.env.SLACK_BOT_TOKEN as string);
    }
    return this.client;
  }

  /** Resolve a user id to a display name, cached per process. */
  private async userName(userId: string | undefined): Promise<string> {
    if (!userId) return 'unknown';
    const cached = this.userCache.get(userId);
    if (cached) return cached;
    try {
      const res = await this.api().users.info({ user: userId });
      const name =
        res.user?.profile?.display_name || res.user?.real_name || res.user?.name || userId;
      this.userCache.set(userId, name);
      return name;
    } catch {
      return userId;
    }
  }

  private async channelName(channelId: string | undefined): Promise<string> {
    if (!channelId) return 'unknown';
    const cached = this.channelCache.get(channelId);
    if (cached) return cached;
    try {
      const res = await this.api().conversations.info({ channel: channelId });
      const name = res.channel?.name ? `#${res.channel.name}` : channelId;
      this.channelCache.set(channelId, name);
      return name;
    } catch {
      return channelId;
    }
  }

  /** Resolve "#general" to a channel id; ids are passed through untouched. */
  private async resolveChannel(channel: string): Promise<string> {
    if (/^[CGD][A-Z0-9]+$/.test(channel)) return channel;
    const wanted = channel.replace(/^#/, '').toLowerCase();
    const res = await this.api().conversations.list({
      limit: 1000,
      types: 'public_channel,private_channel',
      exclude_archived: true,
    });
    const match = (res.channels ?? []).find((c) => c.name?.toLowerCase() === wanted);
    if (!match?.id) throw new Error(`Slack channel not found: ${channel}`);
    this.channelCache.set(match.id, `#${match.name}`);
    return match.id;
  }

  /**
   * `search.messages` requires a user token (xoxp). Bot tokens get `not_allowed_token_type`,
   * which we translate into an actionable message instead of an opaque Slack error code.
   */
  async search(query: string, maxResults = 10): Promise<SlackMessage[]> {
    try {
      const res = await this.api().search.messages({
        query,
        count: Math.min(Math.max(maxResults, 1), 20),
      });
      const matches = res.messages?.matches ?? [];
      const out = await Promise.all(
        matches.map(async (m) => ({
          ts: m.ts ?? '',
          channel: m.channel?.id ?? '',
          channelName: m.channel?.name ? `#${m.channel.name}` : (m.channel?.id ?? ''),
          user: m.user ?? '',
          userName: m.username || (await this.userName(m.user)),
          text: m.text ?? '',
          permalink: m.permalink ?? '',
          threadTs: null,
          replyCount: 0,
        })),
      );
      log.info('SLACK', `search "${query}" -> ${out.length} messages`);
      return out;
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes('not_allowed_token_type')) {
        throw new Error(
          'Slack search requires a user token (xoxp-…). The configured SLACK_BOT_TOKEN cannot call search.messages; use slack_getMessages on a specific channel instead.',
        );
      }
      throw error;
    }
  }

  async getMessages(channel: string, limit = 20): Promise<SlackMessage[]> {
    const channelId = await this.resolveChannel(channel);
    const name = await this.channelName(channelId);
    const res = await this.api().conversations.history({
      channel: channelId,
      limit: Math.min(Math.max(limit, 1), 50),
    });

    const messages = res.messages ?? [];
    const out = await Promise.all(
      messages.map(async (m) => ({
        ts: m.ts ?? '',
        channel: channelId,
        channelName: name,
        user: m.user ?? '',
        userName: await this.userName(m.user),
        text: m.text ?? '',
        permalink: '',
        threadTs: m.thread_ts ?? null,
        replyCount: m.reply_count ?? 0,
      })),
    );
    log.info('SLACK', `getMessages ${name} -> ${out.length} messages`);
    return out;
  }

  async getThreadReplies(channel: string, threadTs: string): Promise<SlackMessage[]> {
    const channelId = await this.resolveChannel(channel);
    const name = await this.channelName(channelId);
    const res = await this.api().conversations.replies({ channel: channelId, ts: threadTs });

    const out = await Promise.all(
      (res.messages ?? []).map(async (m) => ({
        ts: m.ts ?? '',
        channel: channelId,
        channelName: name,
        user: m.user ?? '',
        userName: await this.userName(m.user),
        text: m.text ?? '',
        permalink: '',
        threadTs: m.thread_ts ?? threadTs,
        replyCount: m.reply_count ?? 0,
      })),
    );
    log.info('SLACK', `getThreadReplies ${threadTs} -> ${out.length} replies`);
    return out;
  }

  async execute(tool: string, args: Record<string, unknown>): Promise<unknown> {
    switch (tool) {
      case 'slack_search':
        return this.search(
          requireString(args, 'query', tool),
          optionalNumber(args, 'maxResults', 10, 20),
        );
      case 'slack_getMessages':
        return this.getMessages(
          requireString(args, 'channel', tool),
          optionalNumber(args, 'limit', 20, 50),
        );
      case 'slack_getThreadReplies':
        return this.getThreadReplies(
          requireString(args, 'channel', tool),
          optionalString(args, 'threadTs') ?? requireString(args, 'ts', tool),
        );
      default:
        throw new Error(`Unknown Slack tool: ${tool}`);
    }
  }
}
