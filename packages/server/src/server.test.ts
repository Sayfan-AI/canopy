import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { loadCanopyConfig, watchCanopyConfig } from './config.js';
import { PortfolioEngine } from './sync.js';
import { OutboundWebhookDispatcher } from './outbound.js';
import { buildIssueByPrIdMap, computeCiState, resolveIssueForPullRequest } from './adapters/github.js';
import { buildSlackPermalink, extractPrIdsFromText, SlackReviewThreadAdapter } from './adapters/slack.js';
import type { RawIssue } from '@canopy/core';

describe('Canopy API & Webhooks', () => {
  it('serves initial snapshot and applies GitHub review webhook incrementally', async () => {
    const engine = new PortfolioEngine({ mode: 'demo' });
    await engine.fullSync();
    const app = createApp(engine);

    const res1 = await app.request('/api/snapshot');
    expect(res1.status).toBe(200);
    const snap1 = await res1.json();
    const ftl100Before = snap1.umbrellas.find((u: any) => u.key === 'FTL-100');
    expect(ftl100Before.prs['starworks/warp-drive#1401'].reviewStatus.primary).toBe('approved_human');

    // Simulate a bot CHANGES_REQUESTED webhook on #1401 -> overrides approval to changes_requested_bot
    const hookRes = await app.request('/api/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request_review',
      },
      body: JSON.stringify({
        repository: { full_name: 'starworks/warp-drive' },
        pull_request: { number: 1401 },
        review: {
          user: { login: 'coderabbitai', type: 'Bot' },
          state: 'changes_requested',
          submitted_at: new Date(Date.now() + 5000).toISOString(),
        },
      }),
    });
    expect(hookRes.status).toBe(200);

    const res2 = await app.request('/api/snapshot');
    const snap2 = await res2.json();
    const ftl100After = snap2.umbrellas.find((u: any) => u.key === 'FTL-100');
    expect(ftl100After.prs['starworks/warp-drive#1401'].reviewStatus.primary).toBe('changes_requested_bot');
    expect(ftl100After.prs['starworks/warp-drive#1401'].reviewStatus.hasChangesRequested).toBe(true);
    expect(ftl100After.prs['starworks/warp-drive#1401'].reviewStatus.isApproved).toBe(false);
  });

  it('supports chain metadata annotations and agent attention items via API', async () => {
    const engine = new PortfolioEngine({ mode: 'demo' });
    await engine.fullSync();
    const app = createApp(engine);

    const putRes = await app.request('/api/chains/starworks%2Fwarp-drive%231401/meta', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Custom Warp Stack',
        description: 'Annotated by supervisor agent.',
      }),
    });
    expect(putRes.status).toBe(200);

    const postAttn = await app.request('/api/attention', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-custom-1',
        source: 'cmux',
        session: 'workspace:99',
        summary: 'Need approval before force-push',
        umbrellaKey: 'FTL-100',
      }),
    });
    expect(postAttn.status).toBe(200);

    const snap = await (await app.request('/api/snapshot')).json();
    const ftl100 = snap.umbrellas.find((u: any) => u.key === 'FTL-100');
    expect(ftl100.chains[0].title).toBe('Custom Warp Stack');
    expect(ftl100.chains[0].description).toBe('Annotated by supervisor agent.');
    expect(snap.attention.some((a: any) => a.id === 'sess-custom-1')).toBe(true);

    const delAttn = await app.request('/api/attention/sess-custom-1', { method: 'DELETE' });
    expect(delAttn.status).toBe(200);
    const snap2 = await (await app.request('/api/snapshot')).json();
    expect(snap2.attention.some((a: any) => a.id === 'sess-custom-1')).toBe(false);
  });

  it('emits deterministic transition events and dispatches signed outbound webhooks', async () => {
    const deliveries: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const dispatcher = new OutboundWebhookDispatcher([], {
      fetchFn: async (url, init) => {
        deliveries.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
    });
    const engine = new PortfolioEngine({ mode: 'demo', webhookDispatcher: dispatcher });
    await engine.fullSync();
    const app = createApp(engine);

    const regRes = await app.request('/api/webhooks/outbound', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'agent-hook',
        url: 'https://agent.example.com/canopy',
        events: ['pr.changes_requested', 'attention.added'],
        secret: 'top-secret',
      }),
    });
    expect(regRes.status).toBe(200);

    // Trigger a bot changes_requested review on Warp PR #1401 (which was previously approved)
    await app.request('/api/webhooks/github', {
      method: 'POST',
      headers: { 'x-github-event': 'pull_request_review', 'content-type': 'application/json' },
      body: JSON.stringify({
        repository: { full_name: 'starworks/warp-drive' },
        pull_request: { number: 1401 },
        review: {
          user: { login: 'coderabbitai', type: 'Bot' },
          state: 'changes_requested',
          submitted_at: new Date().toISOString(),
        },
      }),
    });

    // Trigger an attention.added transition
    await app.request('/api/attention', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sess-hook-test',
        source: 'cmux',
        session: 'workspace:7',
        summary: 'Ready for decision',
      }),
    });

    expect(deliveries.length).toBe(2);
    expect(deliveries[0].headers['x-canopy-signature-256']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(deliveries[0].body.events.some((e: any) => e.type === 'pr.changes_requested')).toBe(true);
    expect(deliveries[1].body.events.some((e: any) => e.type === 'attention.added')).toBe(true);

    const recentRes = await app.request('/api/events/recent');
    const recent = await recentRes.json();
    expect(recent.length).toBeGreaterThanOrEqual(2);
  });

  it('overrides a live config file when --demo is passed without modifying it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canopy-demo-flag-'));
    const cfgPath = join(dir, 'config.json');
    const liveJson = JSON.stringify({
      mode: 'live',
      github: { repos: [{ repo: 'starworks/warp-drive', label: 'Warp' }] },
    });
    writeFileSync(cfgPath, liveJson, 'utf8');
    try {
      const normal = loadCanopyConfig(['node', 'index.js', '--config', cfgPath]);
      expect(normal.config.mode).toBe('live');
      expect(normal.configPath).toBe(cfgPath);

      const forcedDemo = loadCanopyConfig(['node', 'index.js', '--config', cfgPath, '--demo']);
      expect(forcedDemo.config.mode).toBe('demo');
      expect(forcedDemo.configPath).toBeUndefined();
      expect(readFileSync(cfgPath, 'utf8')).toBe(liveJson);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hot-reloads valid config changes, ignores invalid writes, and broadcasts snapshots on reconfigure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canopy-hot-reload-'));
    const cfgPath = join(dir, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ mode: 'live', linear: { umbrellaKeys: ['ENG-1'] } }), 'utf8');

    const reloaded: string[][] = [];
    const errors: unknown[] = [];
    const watcher = watchCanopyConfig(
      cfgPath,
      (cfg) => {
        reloaded.push(cfg.linear?.umbrellaKeys ?? []);
      },
      { debounceMs: 40, onError: (err) => errors.push(err) },
    );

    try {
      // Truncated / invalid JSON should be ignored without crashing
      writeFileSync(cfgPath, '{"mode": "live", "linear": {', 'utf8');
      await new Promise((r) => setTimeout(r, 120));
      expect(reloaded.length).toBe(0);
      expect(errors.length).toBeGreaterThanOrEqual(1);

      // Valid JSON update should trigger a reload
      writeFileSync(cfgPath, JSON.stringify({ mode: 'live', linear: { umbrellaKeys: ['ENG-1', 'ENG-2'] } }), 'utf8');
      await new Promise((r) => setTimeout(r, 150));
      expect(reloaded).toEqual([['ENG-1', 'ENG-2']]);

      // Engine.reconfigure swaps tracker and notifies subscribers
      const engine = new PortfolioEngine({ mode: 'demo' });
      await engine.fullSync();
      let seenKeys: string[] = [];
      engine.subscribe((snap) => {
        seenKeys = snap.umbrellas.map((u) => u.key);
      });
      await engine.reconfigure({
        tracker: {
          name: 'custom-tracker',
          async fetchUmbrellasAndIssues() {
            return {
              umbrellas: [
                {
                  key: 'ENG-2',
                  shortName: 'Reconfigured umbrella',
                  title: 'Reconfigured umbrella',
                  description: '',
                  url: 'https://linear.app/test/issue/ENG-2',
                  status: 'active',
                  color: '#1B707B',
                  totalIssues: 0,
                  doneIssues: 0,
                },
              ],
              issues: [],
            };
          },
        },
      });
      expect(seenKeys).toContain('ENG-2');
    } finally {
      watcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers explicit tracker PR attachment over legacy branch-name issue key', () => {
    const legacyDone: RawIssue = {
      key: 'ENG-10',
      title: 'Legacy parent issue',
      url: 'https://linear.app/test/issue/ENG-10',
      umbrellaKey: 'ENG-1',
      status: 'Done',
      completed: true,
      blocksKeys: [],
      blockedByKeys: [],
      linkedPrUrls: ['https://github.com/acme/widget/pull/100'],
    };
    const splitChild: RawIssue = {
      key: 'ENG-20',
      title: 'Split follow-up issue under new umbrella',
      url: 'https://linear.app/test/issue/ENG-20',
      umbrellaKey: 'ENG-2',
      status: 'In Progress',
      completed: false,
      blocksKeys: [],
      blockedByKeys: [],
      linkedPrUrls: ['https://github.com/acme/widget/pull/101'],
    };
    const issues = [legacyDone, splitChild];
    const issueByKey = new Map(issues.map((i) => [i.key.toUpperCase(), i]));
    const issueByPrId = buildIssueByPrIdMap(issues);

    // PR #101 has a legacy branch referencing ENG-10, but ENG-20 explicitly attaches PR #101
    const attached = resolveIssueForPullRequest(
      'acme/widget#101',
      'DEV/ENG-10-SPLIT-WORK SOME TITLE',
      issueByKey,
      issueByPrId,
    );
    expect(attached.issueKey).toBe('ENG-20');
    expect(attached.matchedIssue?.umbrellaKey).toBe('ENG-2');

    // PR #102 has no tracker attachment, so it falls back to branch-name matching
    const fallback = resolveIssueForPullRequest(
      'acme/widget#102',
      'DEV/ENG-10-FOLLOWUP SOME TITLE',
      issueByKey,
      issueByPrId,
    );
    expect(fallback.issueKey).toBe('ENG-10');
    expect(fallback.matchedIssue?.umbrellaKey).toBe('ENG-1');
  });

  it('extracts PR IDs, builds Slack permalinks, and loads cached review thread links', async () => {
    expect(
      extractPrIdsFromText('Please review https://github.com/acme/widget/pull/42 and https://github.com/acme/widget/pull/43'),
    ).toEqual(['acme/widget#42', 'acme/widget#43']);
    expect(buildSlackPermalink('https://acme.slack.com/', 'C0123456789', '1796699350.641179')).toBe(
      'https://acme.slack.com/archives/C0123456789/p1796699350641179',
    );

    const dir = mkdtempSync(join(tmpdir(), 'canopy-slack-test-'));
    try {
      const cachePath = join(dir, 'review-threads.json');
      writeFileSync(
        cachePath,
        JSON.stringify({
          'acme/widget#42': 'https://acme.slack.com/archives/C0123456789/p1796699350641179',
        }),
        'utf8',
      );
      const adapter = new SlackReviewThreadAdapter({ cachePath });
      const links = await adapter.fetchReviewThreadUrls();
      expect(links.get('acme/widget#42')).toBe(
        'https://acme.slack.com/archives/C0123456789/p1796699350641179',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores non-blocking CI failures when computing blocking ciState', () => {
    const required = new Set(['ci/tests', 'ownership/check']);

    // Required checks passing, non-blocking check failing -> SUCCESS (not FAILURE)
    const passing = computeCiState(
      'FAILURE',
      [
        { __typename: 'StatusContext', context: 'ci/tests', state: 'SUCCESS' },
        { __typename: 'StatusContext', context: 'ownership/check', state: 'SUCCESS' },
        { __typename: 'StatusContext', context: '[Non Blocking] Audit', state: 'FAILURE' },
      ],
      required,
    );
    expect(passing.ciState).toBe('SUCCESS');
    expect(passing.nonBlockingCiFailures).toEqual(['[Non Blocking] Audit']);

    // Required check pending, non-blocking check failing -> PENDING (not FAILURE)
    const pending = computeCiState(
      'FAILURE',
      [
        { __typename: 'StatusContext', context: 'ci/tests', state: 'SUCCESS' },
        { __typename: 'StatusContext', context: 'ownership/check', state: 'PENDING' },
        { __typename: 'StatusContext', context: '[Non Blocking] Audit', state: 'FAILURE' },
      ],
      required,
    );
    expect(pending.ciState).toBe('PENDING');
    expect(pending.nonBlockingCiFailures).toEqual(['[Non Blocking] Audit']);

    // Required check failing -> FAILURE
    const failing = computeCiState(
      'FAILURE',
      [
        { __typename: 'CheckRun', name: 'ci/tests', status: 'COMPLETED', conclusion: 'FAILURE' },
        { __typename: 'StatusContext', context: 'ownership/check', state: 'SUCCESS' },
      ],
      required,
    );
    expect(failing.ciState).toBe('FAILURE');
    expect(failing.nonBlockingCiFailures).toBeUndefined();
  });
});
