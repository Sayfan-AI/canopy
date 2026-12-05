import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { PortfolioEngine } from './sync.js';
import { handleGitHubWebhook, handleLinearWebhook, verifyHmacSha256 } from './webhooks.js';

export function createApp(engine: PortfolioEngine, opts?: { githubWebhookSecret?: string; linearWebhookSecret?: string }) {
  const app = new Hono();

  app.use('/api/*', cors());

  app.get('/healthz', async (c) => {
    const snap = await engine.getSnapshot();
    return c.json({
      ok: true,
      mode: snap.mode,
      generatedAt: snap.generatedAt,
      umbrellas: snap.umbrellas.length,
      sseClients: engine.clientCount,
    });
  });

  app.get('/api/snapshot', async (c) => {
    const snap = await engine.getSnapshot();
    return c.json(snap);
  });

  app.post('/api/refresh', async (c) => {
    const snap = await engine.fullSync();
    return c.json(snap);
  });

  // Chain annotation API (for agents or users to attach semantic title/description to auto-inferred chains)
  app.get('/api/chains/meta', async (c) => {
    return c.json(await engine.getChainMeta());
  });

  app.put('/api/chains/:id/meta', async (c) => {
    const chainKey = decodeURIComponent(c.req.param('id'));
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      description?: string;
      issueKey?: string;
      issueUrl?: string;
    };
    const snap = await engine.setChainMeta(chainKey, {
      title: body.title?.trim() || undefined,
      description: body.description?.trim() || undefined,
      issueKey: body.issueKey?.trim() || undefined,
      issueUrl: body.issueUrl?.trim() || undefined,
    });
    return c.json({ ok: true, chainKey, generatedAt: snap.generatedAt });
  });

  app.delete('/api/chains/:id/meta', async (c) => {
    const chainKey = decodeURIComponent(c.req.param('id'));
    const snap = await engine.setChainMeta(chainKey, null);
    return c.json({ ok: true, chainKey, generatedAt: snap.generatedAt });
  });

  // Agent attention API (e.g. cmux / Claude / Codex sessions waiting on human input)
  app.get('/api/attention', async (c) => {
    return c.json(await engine.getAttention());
  });

  app.post('/api/attention', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      id?: string;
      source?: string;
      session?: string;
      summary?: string;
      umbrellaKey?: string;
      prId?: string;
      url?: string;
      since?: string;
    };
    if (!body.id || !body.summary) {
      return c.json({ error: 'Fields "id" and "summary" are required' }, 400);
    }
    const snap = await engine.upsertAttention({
      id: body.id,
      source: body.source ?? 'agent',
      session: body.session ?? body.id,
      summary: body.summary,
      umbrellaKey: body.umbrellaKey,
      prId: body.prId,
      url: body.url,
      since: body.since ?? new Date().toISOString(),
    });
    return c.json({ ok: true, count: snap.attention.length });
  });

  app.delete('/api/attention/:id', async (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const snap = await engine.removeAttention(id);
    return c.json({ ok: true, count: snap.attention.length });
  });

  // Recent deterministic transition events & outbound webhook subscriptions for agents
  app.get('/api/events/recent', (c) => {
    return c.json(engine.getRecentEvents());
  });

  app.get('/api/webhooks/outbound', (c) => {
    return c.json(engine.listOutboundWebhooks());
  });

  app.post('/api/webhooks/outbound', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      id?: string;
      url?: string;
      events?: Array<any>;
      secret?: string;
      headers?: Record<string, string>;
    };
    if (!body.url) {
      return c.json({ error: 'Field "url" is required' }, 400);
    }
    const registered = engine.registerOutboundWebhook({
      id: body.id,
      url: body.url,
      events: body.events,
      secret: body.secret,
      headers: body.headers,
    });
    return c.json({ ok: true, webhook: registered });
  });

  app.delete('/api/webhooks/outbound/:id', (c) => {
    const id = decodeURIComponent(c.req.param('id'));
    const removed = engine.removeOutboundWebhook(id);
    return c.json({ ok: true, removed });
  });

  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      const initial = await engine.getSnapshot();
      await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(initial) });

      const unsubSnap = engine.subscribe((snap) => {
        void stream.writeSSE({ event: 'snapshot', data: JSON.stringify(snap) });
      });
      const unsubTransitions = engine.subscribeTransitions((events) => {
        void stream.writeSSE({ event: 'transition', data: JSON.stringify(events) });
      });

      const heartbeat = setInterval(() => {
        void stream.writeSSE({ event: 'ping', data: String(Date.now()) });
      }, 25_000);

      stream.onAbort(() => {
        clearInterval(heartbeat);
        unsubSnap();
        unsubTransitions();
      });

      await new Promise(() => {});
    });
  });

  app.post('/api/webhooks/github', async (c) => {
    const raw = await c.req.text();
    const sig = c.req.header('x-hub-signature-256');
    if (!verifyHmacSha256(raw, sig, opts?.githubWebhookSecret)) {
      return c.json({ error: 'Invalid GitHub webhook signature' }, 401);
    }
    const eventType = c.req.header('x-github-event') ?? 'unknown';
    const payload = JSON.parse(raw || '{}');
    const result = await handleGitHubWebhook(engine, eventType, payload);
    return c.json(result);
  });

  app.post('/api/webhooks/linear', async (c) => {
    const raw = await c.req.text();
    const sig = c.req.header('linear-signature');
    if (opts?.linearWebhookSecret && !verifyHmacSha256(raw, sig ? `sha256=${sig}` : undefined, opts.linearWebhookSecret)) {
      return c.json({ error: 'Invalid Linear webhook signature' }, 401);
    }
    const payload = JSON.parse(raw || '{}');
    const result = await handleLinearWebhook(engine, payload);
    return c.json(result);
  });

  return app;
}
