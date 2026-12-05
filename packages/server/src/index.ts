import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_REVIEW_POLICY } from '@canopy/core';
import { GitHubCodeHostAdapter } from './adapters/github.js';
import { LinearTrackerAdapter } from './adapters/linear.js';
import { createApp } from './app.js';
import { loadCanopyConfig, resolveGitHubToken } from './config.js';
import { PortfolioEngine } from './sync.js';

const { configPath, config } = loadCanopyConfig();
const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';

let engine: PortfolioEngine;
const wantsLive = config.mode === 'live' || (Boolean(config.github?.repos?.length) && config.mode !== 'demo');

if (wantsLive && config.github?.repos?.length) {
  const ghToken = resolveGitHubToken(config.github.user);
  const linearKey = process.env.LINEAR_API_KEY;
  if (!ghToken) {
    throw new Error('Live mode requires GITHUB_TOKEN, GH_TOKEN, or an authenticated `gh` CLI account.');
  }
  const codeHost = new GitHubCodeHostAdapter({
    token: ghToken,
    repos: config.github.repos,
    author: config.github.author,
  });
  const tracker = linearKey
    ? new LinearTrackerAdapter({
        apiKey: linearKey,
        team: config.linear?.team,
        project: config.linear?.project,
        umbrellaKeys: config.linear?.umbrellaKeys,
      })
    : {
        name: 'GitHub-only (no LINEAR_API_KEY)',
        async fetchUmbrellasAndIssues() {
          return { umbrellas: [], issues: [] };
        },
      };

  engine = new PortfolioEngine({
    mode: 'live',
    tracker,
    codeHost,
    policy: { ...DEFAULT_REVIEW_POLICY, ...(config.policy ?? {}) },
    outboundWebhooks: config.outboundWebhooks,
  });
  console.log(`Canopy loaded live config from ${configPath}`);
} else {
  engine = new PortfolioEngine({
    mode: 'demo',
    policy: { ...DEFAULT_REVIEW_POLICY, ...(config.policy ?? {}) },
    outboundWebhooks: config.outboundWebhooks,
  });
  console.log('Canopy running in demo mode (create ~/.config/canopy/config.json for live repos)');
}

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
const reconcileSeconds = Number(
  process.env.RECONCILE_INTERVAL_SECONDS ?? config.reconcileIntervalSeconds ?? 900,
);
if (reconcileSeconds > 0) {
  setInterval(() => {
    void engine.fullSync();
  }, reconcileSeconds * 1000).unref();
}

serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`Canopy server listening on http://${hostname}:${info.port}`);
});
