import { describe, expect, it } from 'vitest';
import {
  buildPortfolioSnapshot,
  classifyReviewState,
  DemoCodeHostAdapter,
  DemoTrackerAdapter,
  evaluateConvergence,
} from './index.js';

describe('classifyReviewState precedence', () => {
  it('treats human approval + bot CHANGES_REQUESTED as changes_requested_bot (not approved)', () => {
    const status = classifyReviewState(
      [
        { author: 'alice', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z' },
        { author: 'coderabbitai', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-04T11:00:00Z' },
      ],
      false,
    );
    expect(status.primary).toBe('changes_requested_bot');
    expect(status.hasChangesRequested).toBe(true);
    expect(status.changesRequestedByBot).toBe(true);
    expect(status.changesRequestedByHuman).toBe(false);
    expect(status.isApproved).toBe(false);
    expect(status.humanApprovers).toEqual(['alice']);
  });

  it('treats bot approval + human CHANGES_REQUESTED as changes_requested_human', () => {
    const status = classifyReviewState(
      [
        { author: 'coderabbitai', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z' },
        { author: 'bob', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-04T11:00:00Z' },
      ],
      false,
    );
    expect(status.primary).toBe('changes_requested_human');
    expect(status.hasChangesRequested).toBe(true);
    expect(status.changesRequestedByHuman).toBe(true);
    expect(status.isApproved).toBe(false);
  });

  it('distinguishes bot-only approval from human approval', () => {
    const botOnly = classifyReviewState(
      [{ author: 'coderabbitai', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z' }],
      false,
    );
    expect(botOnly.primary).toBe('approved_bot');
    expect(botOnly.isApproved).toBe(true);
    expect(botOnly.approvedByBot).toBe(true);
    expect(botOnly.approvedByHuman).toBe(false);

    const human = classifyReviewState(
      [{ author: 'alice', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z' }],
      false,
    );
    expect(human.primary).toBe('approved_human');
    expect(human.isApproved).toBe(true);
    expect(human.approvedByHuman).toBe(true);
  });
});

describe('buildPortfolioSnapshot', () => {
  it('builds deterministic chains, root blockers, and convergence flags from demo data', async () => {
    const tracker = new DemoTrackerAdapter();
    const codeHost = new DemoCodeHostAdapter();
    const { umbrellas, issues } = await tracker.fetchUmbrellasAndIssues();
    const pullRequests = await codeHost.fetchOpenPullRequests(issues);

    const snap = buildPortfolioSnapshot({
      umbrellas,
      issues,
      pullRequests,
      mode: 'demo',
      sources: [tracker.name, codeHost.name],
    });

    expect(snap.umbrellas).toHaveLength(4);
    const eng100 = snap.umbrellas.find((u) => u.key === 'ENG-100')!;
    expect(eng100.chains).toHaveLength(2);
    expect(eng100.chains[0].nodes.map((n) => n.prId)).toEqual([
      'acme/platform#1401',
      'acme/platform#1408',
      'acme/platform#1415',
    ]);
    expect(eng100.prs['acme/platform#1401'].isBlockingDownstream).toBe(true);
    expect(eng100.prs['acme/platform#1401'].isBlockedByPr).toBe(false);
    expect(eng100.prs['acme/platform#1408'].isBlockedByPr).toBe(true);

    const eng300 = snap.umbrellas.find((u) => u.key === 'ENG-300')!;
    const pr1388 = eng300.prs['acme/platform#1388'];
    expect(pr1388.reviewStatus.primary).toBe('changes_requested_bot');
    expect(pr1388.convergence.converging).toBe(false);
    expect(pr1388.convergence.reasons.length).toBeGreaterThanOrEqual(2);
  });

  it('flags non-converging PRs when exceeding LOC or review round thresholds', () => {
    const status = classifyReviewState([], false);
    const conv = evaluateConvergence(
      {
        id: 'x#1',
        repo: 'x',
        number: 1,
        title: 'big',
        url: 'https://example.com',
        umbrellaKey: 'U1',
        isDraft: false,
        headBranch: 'feat',
        baseBranch: 'main',
        mergeable: 'MERGEABLE',
        ciState: 'SUCCESS',
        additions: 2200,
        deletions: 600,
        reviewRounds: 5,
        updatedAt: new Date().toISOString(),
        reviews: [],
      },
      status,
    );
    expect(conv.converging).toBe(false);
    expect(conv.reasons.length).toBe(2);
  });
});
