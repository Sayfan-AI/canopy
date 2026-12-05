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

  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      const initial = await engine.getSnapshot();
      await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(initial) });

      const unsub = engine.subscribe((snap) => {
        void stream.writeSSE({ event: 'snapshot', data: JSON.stringify(snap) });
      });

      const heartbeat = setInterval(() => {
        void stream.writeSSE({ event: 'ping', data: String(Date.now()) });
      }, 25_000);

      stream.onAbort(() => {
        clearInterval(heartbeat);
        unsub();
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
