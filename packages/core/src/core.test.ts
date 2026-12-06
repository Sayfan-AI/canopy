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

    expect(snap.umbrellas).toHaveLength(5);
    const adhoc = snap.umbrellas.find((u) => u.isSynthetic)!;
    expect(adhoc.shortName).toBe('Ad-hoc PRs');
    expect(adhoc.counts.openPrs).toBe(2);
    expect(adhoc.prs['starworks/station-galley#42'].readyToMerge).toBe(true);

    const ftl100 = snap.umbrellas.find((u) => u.key === 'FTL-100')!;
    expect(ftl100.chains).toHaveLength(2);
    expect(ftl100.chains[0].nodes.map((n) => n.prId)).toEqual([
      'starworks/warp-drive#1401',
      'starworks/warp-drive#1408',
      'starworks/warp-drive#1415',
    ]);
    expect(ftl100.prs['starworks/warp-drive#1401'].isBlockingDownstream).toBe(true);
    expect(ftl100.prs['starworks/warp-drive#1401'].isBlockedByPr).toBe(false);
    expect(ftl100.prs['starworks/warp-drive#1401'].readyToMerge).toBe(true);
    expect(ftl100.prs['starworks/warp-drive#1408'].isBlockedByPr).toBe(true);
    expect(ftl100.prs['starworks/warp-drive#1408'].readyToMerge).toBe(false);

    const dys300 = snap.umbrellas.find((u) => u.key === 'DYS-300')!;
    const pr1388 = dys300.prs['starworks/dyson-grid#1388'];
    expect(pr1388.reviewStatus.primary).toBe('changes_requested_bot');
    expect(pr1388.convergence.converging).toBe(false);
    expect(pr1388.convergence.reasons.length).toBeGreaterThanOrEqual(2);
    // DYS-302 has 2 unresolved threads so not readyToMerge even though human-approved
    expect(dys300.prs['starworks/helios-ops#598'].readyToMerge).toBe(false);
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

    // Once approved with no active change requests, the PR has converged.
    const approved = classifyReviewState(
      [{ author: 'alice', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z' }],
      false,
    );
    const convApproved = evaluateConvergence(
      {
        id: 'x#2',
        repo: 'x',
        number: 2,
        title: 'approved after 5 rounds',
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
        reviews: [{ author: 'alice', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z' }],
      },
      approved,
    );
    expect(convApproved.converging).toBe(true);
    expect(convApproved.reasons).toEqual([]);
  });

  it('includes non-PR workspaces whose issues belong to an umbrella and excludes PR-backed or anchor workspaces', async () => {
    const tracker = new DemoTrackerAdapter();
    const codeHost = new DemoCodeHostAdapter();
    const { umbrellas, issues } = await tracker.fetchUmbrellasAndIssues();
    const pullRequests = await codeHost.fetchOpenPullRequests(issues);

    const extraIssue = {
      key: 'FTL-199',
      title: 'Draft containment shield telemetry',
      url: 'https://linear.app/starworks/issue/FTL-199',
      status: 'In Progress',
      completed: false,
      umbrellaKey: 'FTL-100',
      blocksKeys: [],
      blockedByKeys: [],
    };
    const snap = buildPortfolioSnapshot({
      umbrellas,
      issues: [...issues, extraIssue],
      pullRequests,
      workspaces: [
        { id: 'ws:anchor', title: 'wt-ftl-100-umbrella', issueKey: 'FTL-100', source: 'cmux' },
        { id: 'ws:has-pr', title: 'ftl-101-existing-pr', issueKey: 'FTL-101', source: 'cmux' },
        { id: 'ws:no-pr', title: 'ftl-199-telemetry', issueKey: 'FTL-199', cwd: '/work/ftl-199', source: 'cmux' },
        { id: 'ws:unknown', title: 'misc-999-unrelated', issueKey: 'MISC-999', source: 'cmux' },
      ],
      mode: 'demo',
      sources: ['demo', 'cmux'],
    });

    const ftl = snap.umbrellas.find((u) => u.key === 'FTL-100')!;
    expect(ftl.counts.workspaces).toBe(1);
    expect(ftl.workspaces.map((w) => w.issueKey)).toEqual(['FTL-199']);
    expect(ftl.workspaces[0].issueTitle).toBe('Draft containment shield telemetry');
  });
});
