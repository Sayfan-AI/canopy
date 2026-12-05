import crypto from 'node:crypto';
import type { CanopyTransitionEvent, CanopyTransitionType } from '@canopy/core';

export interface OutboundWebhookConfig {
  id?: string;
  url: string;
  /** Event types to subscribe to. Omit or pass ['*'] to receive all transition events. */
  events?: Array<CanopyTransitionType | '*'>;
  /** Optional HMAC-SHA256 signing secret (sent as X-Canopy-Signature-256: sha256=<hex>). */
  secret?: string;
  /** Optional extra HTTP headers (e.g. Authorization: Bearer ...). */
  headers?: Record<string, string>;
}

export interface RegisteredWebhook {
  id: string;
  url: string;
  events: Array<CanopyTransitionType | '*'>;
  hasSecret: boolean;
}

interface StoredWebhook {
  id: string;
  url: string;
  events: Array<CanopyTransitionType | '*'>;
  secret?: string;
  headers?: Record<string, string>;
}

export type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

export class OutboundWebhookDispatcher {
  private readonly targets = new Map<string, StoredWebhook>();
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private counter = 0;

  constructor(
    initial: OutboundWebhookConfig[] = [],
    opts: { fetchFn?: FetchLike; timeoutMs?: number } = {},
  ) {
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 5000;
    for (const cfg of initial) {
      this.register(cfg);
    }
  }

  register(cfg: OutboundWebhookConfig): RegisteredWebhook {
    const id = cfg.id?.trim() || `wh_${++this.counter}`;
    const stored: StoredWebhook = {
      id,
      url: cfg.url,
      events: cfg.events?.length ? cfg.events : ['*'],
      secret: cfg.secret,
      headers: cfg.headers,
    };
    this.targets.set(id, stored);
    return {
      id: stored.id,
      url: stored.url,
      events: stored.events,
      hasSecret: Boolean(stored.secret),
    };
  }

  remove(id: string): boolean {
    return this.targets.delete(id);
  }

  list(): RegisteredWebhook[] {
    return Array.from(this.targets.values()).map((w) => ({
      id: w.id,
      url: w.url,
      events: w.events,
      hasSecret: Boolean(w.secret),
    }));
  }

  async dispatch(events: CanopyTransitionEvent[]): Promise<void> {
    if (!events.length || this.targets.size === 0) return;

    const deliveries: Promise<void>[] = [];
    for (const target of this.targets.values()) {
      const matched = events.filter(
        (ev) => target.events.includes('*') || target.events.includes(ev.type),
      );
      if (!matched.length) continue;

      const body = JSON.stringify({
        source: 'canopy',
        sentAt: new Date().toISOString(),
        events: matched,
      });

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'user-agent': 'canopy-outbound-webhook',
        ...(target.headers ?? {}),
      };

      if (target.secret) {
        const digest = crypto.createHmac('sha256', target.secret).update(body).digest('hex');
        headers['x-canopy-signature-256'] = `sha256=${digest}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      deliveries.push(
        this.fetchFn(target.url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        })
          .then((res) => {
            if (!res.ok) {
              console.warn(`[canopy] outbound webhook ${target.id} returned HTTP ${res.status}`);
            }
          })
          .catch((err) => {
            console.warn(`[canopy] outbound webhook ${target.id} failed:`, err?.message ?? err);
          })
          .finally(() => clearTimeout(timer)),
      );
    }

    await Promise.allSettled(deliveries);
  }
}
