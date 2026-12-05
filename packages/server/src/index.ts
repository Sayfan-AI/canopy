import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.js';
import { PortfolioEngine } from './sync.js';

const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';
const engine = new PortfolioEngine({ mode: 'demo' });

await engine.fullSync();

const app = createApp(engine, {
  githubWebhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
  linearWebhookSecret: process.env.LINEAR_WEBHOOK_SECRET,
});

// Serve built web bundle when present (single-process production/local UX)
const webDist = resolve(import.meta.dirname, '../../web/dist');
if (existsSync(webDist)) {
  app.use('/*', serveStatic({ root: webDist }));
}

// Optional slow safety-net reconcile (default 15 minutes) so missed webhooks self-heal
const reconcileSeconds = Number(process.env.RECONCILE_INTERVAL_SECONDS ?? 900);
if (reconcileSeconds > 0) {
  setInterval(() => {
    void engine.fullSync();
  }, reconcileSeconds * 1000).unref();
}

serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`Canopy server listening on http://${hostname}:${info.port}`);
});
