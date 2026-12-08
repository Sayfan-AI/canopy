import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReviewThreadAdapter } from '@canopy/core';
import { defaultConfigDir } from '../config.js';

export interface SlackReviewThreadConfig {
  /** Slack channel ID where PRs are posted for review (e.g. "C0123456789"). */
  channelId?: string;
  /** Slack workspace base URL (e.g. "https://acme.slack.com"). */
  workspaceUrl?: string;
  /** Maximum recent messages to scan from the review channel (default 200). */
  lookbackLimit?: number;
  /** Optional local JSON cache file mapping "owner/repo#number" -> thread URL. */
  cachePath?: string;
  /** Optional Slack API token; defaults to SLACK_TOKEN / SLACK_BOT_TOKEN / SLACK_USER_TOKEN. */
  token?: string;
}

const PR_URL_RE = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/gi;

export function extractPrIdsFromText(text: string): string[] {
  const ids = new Set<string>();
  let match: RegExpExecArray | null;
  PR_URL_RE.lastIndex = 0;
  while ((match = PR_URL_RE.exec(text)) !== null) {
    ids.add(`${match[1]}/${match[2]}#${match[3]}`.toLowerCase());
  }
  return Array.from(ids);
}

export function buildSlackPermalink(workspaceUrl: string, channelId: string, ts: string): string {
  const base = workspaceUrl.replace(/\/+$/, '');
  const compactTs = ts.replace('.', '');
  return `${base}/archives/${channelId}/p${compactTs}`;
}

function readReviewThreadCache(cachePath: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!existsSync(cachePath)) return result;
  try {
    const raw = readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) {
        result.set(k.trim().toLowerCase(), v.trim());
      }
    }
  } catch {
    // Ignore malformed optional cache file
  }
  return result;
}

export class SlackReviewThreadAdapter implements ReviewThreadAdapter {
  readonly name = 'Slack';
  private readonly channelId?: string;
  private readonly workspaceUrl?: string;
  private readonly lookbackLimit: number;
  private readonly cachePath: string;
  private readonly token?: string;

  constructor(cfg?: SlackReviewThreadConfig) {
    this.channelId = cfg?.channelId?.trim() || undefined;
    this.workspaceUrl = cfg?.workspaceUrl?.trim() || undefined;
    this.lookbackLimit = Math.max(1, Math.min(1000, cfg?.lookbackLimit ?? 200));
    this.cachePath = cfg?.cachePath?.trim() || join(defaultConfigDir(), 'review-threads.json');
    this.token =
      cfg?.token?.trim() ||
      process.env.SLACK_TOKEN?.trim() ||
      process.env.SLACK_BOT_TOKEN?.trim() ||
      process.env.SLACK_USER_TOKEN?.trim() ||
      undefined;
  }

  async fetchReviewThreadUrls(): Promise<Map<string, string>> {
    const map = readReviewThreadCache(this.cachePath);
    if (!this.token || !this.channelId || !this.workspaceUrl) {
      return map;
    }

    try {
      let cursor = '';
      let remaining = this.lookbackLimit;
      const seenNewest = new Set<string>();

      while (remaining > 0) {
        const pageLimit = Math.min(200, remaining);
        const params = new URLSearchParams({
          channel: this.channelId,
          limit: String(pageLimit),
        });
        if (cursor) params.set('cursor', cursor);

        const res = await fetch(`https://slack.com/api/conversations.history?${params.toString()}`, {
          headers: { Authorization: `Bearer ${this.token}` },
        });
        if (!res.ok) break;
        const json = (await res.json()) as {
          ok?: boolean;
          messages?: Array<{ ts?: string; text?: string; attachments?: Array<{ text?: string; fallback?: string }> }>;
          response_metadata?: { next_cursor?: string };
        };
        if (!json.ok || !Array.isArray(json.messages) || json.messages.length === 0) break;

        for (const msg of json.messages) {
          if (!msg.ts) continue;
          const parts = [msg.text ?? ''];
          for (const att of msg.attachments ?? []) {
            if (att.text) parts.push(att.text);
            if (att.fallback) parts.push(att.fallback);
          }
          const combined = parts.join('\n');
          const prIds = extractPrIdsFromText(combined);
          if (prIds.length === 0) continue;
          const permalink = buildSlackPermalink(this.workspaceUrl, this.channelId, msg.ts);
          for (const prId of prIds) {
            // conversations.history returns newest messages first; keep the newest post per PR
            if (!seenNewest.has(prId)) {
              seenNewest.add(prId);
              map.set(prId, permalink);
            }
          }
        }

        remaining -= json.messages.length;
        cursor = json.response_metadata?.next_cursor ?? '';
        if (!cursor) break;
      }
    } catch {
      // Fall back cleanly to any cached links
    }

    return map;
  }
}
