import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_REVIEW_POLICY } from '@canopy/core';
import { CmuxWorkspaceAdapter } from './adapters/cmux.js';
import { GitHubCodeHostAdapter } from './adapters/github.js';
import { LinearMcpTrackerAdapter } from './adapters/linear-mcp.js';
import { LinearTrackerAdapter } from './adapters/linear.js';
import { SlackReviewThreadAdapter } from './adapters/slack.js';
import { createApp } from './app.js';
import { CanopyConfig, loadCanopyConfig, resolveGitHubToken, watchCanopyConfig } from './config.js';
import { PortfolioEngine } from './sync.js';

function buildLiveRuntime(cfg: CanopyConfig) {
  if (!cfg.github?.repos?.length) {
    throw new Error('Live config requires at least one repo in github.repos.');
  }
  const ghToken = resolveGitHubToken(cfg.github.user);
  if (!ghToken) {
    throw new Error('Live mode requires GITHUB_TOKEN, GH_TOKEN, or an authenticated `gh` CLI account.');
  }
  const linearKey = process.env.LINEAR_API_KEY;
  const linearMcpToken = process.env.LINEAR_MCP_TOKEN;
  const wantsLinearMcp =
    cfg.linear?.mode === 'mcp' || (cfg.linear?.mode !== 'api' && Boolean(cfg.linear?.mcpUrl));

  const codeHost = new GitHubCodeHostAdapter({
    token: ghToken,
    repos: cfg.github.repos,
    author: cfg.github.author,
  });
  const tracker = wantsLinearMcp
    ? new LinearMcpTrackerAdapter({
        mcpUrl: cfg.linear?.mcpUrl,
        token: linearMcpToken,
        headers: cfg.linear?.mcpHeaders,
        toolName: cfg.linear?.mcpToolName,
        team: cfg.linear?.team,
        project: cfg.linear?.project,
        umbrellaKeys: cfg.linear?.umbrellaKeys,
      })
    : linearKey
      ? new LinearTrackerAdapter({
          apiKey: linearKey,
          team: cfg.linear?.team,
          project: cfg.linear?.project,
          umbrellaKeys: cfg.linear?.umbrellaKeys,
        })
      : {
          name: 'GitHub-only (no LINEAR_API_KEY or Linear MCP configured)',
          async fetchUmbrellasAndIssues() {
            return { umbrellas: [], issues: [] };
          },
        };

  const reviewThreadProvider = new SlackReviewThreadAdapter(cfg.slack);

  return {
    codeHost,
    tracker,
    reviewThreadProvider,
    policy: { ...DEFAULT_REVIEW_POLICY, ...(cfg.policy ?? {}) },
  };
}

const { configPath, config } = loadCanopyConfig();
const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? '127.0.0.1';

let engine: PortfolioEngine;
const wantsLive = config.mode === 'live' || (Boolean(config.github?.repos?.length) && config.mode !== 'demo');

if (wantsLive && config.github?.repos?.length) {
  const { codeHost, tracker, reviewThreadProvider, policy } = buildLiveRuntime(config);
  engine = new PortfolioEngine({
    mode: 'live',
    tracker,
    codeHost,
    workspaceProvider: new CmuxWorkspaceAdapter(),
    reviewThreadProvider,
    policy,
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

try {
  await engine.fullSync();
} catch (err) {
  console.error('Canopy initial sync failed (will retry on next reconcile):', err);
}

if (wantsLive && configPath) {
  watchCanopyConfig(configPath, async (nextCfg) => {
    try {
      if (nextCfg.mode === 'demo') {
        console.warn('Canopy config reload: switching between live and demo mode requires a server restart.');
        return;
      }
      const { codeHost, tracker, reviewThreadProvider, policy } = buildLiveRuntime(nextCfg);
      await engine.reconfigure({ codeHost, tracker, reviewThreadProvider, policy });
      console.log(`Canopy hot-reloaded config from ${configPath}`);
    } catch (err) {
      console.error('Canopy config hot-reload failed (keeping previous state):', err);
    }
  });
}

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
    void engine.fullSync().catch((err) => {
      console.error('Canopy periodic reconcile failed (keeping last snapshot):', err);
    });
  }, reconcileSeconds * 1000).unref();
}

serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`Canopy server listening on http://${hostname}:${info.port}`);
});
