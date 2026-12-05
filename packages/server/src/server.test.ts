import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { PortfolioEngine } from './sync.js';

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
});
