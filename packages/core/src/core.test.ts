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

  it('groups flat dependency-linked workspaces and single-PR foundation roots into chains', () => {
    const snap = buildPortfolioSnapshot({
      umbrellas: [
        {
          key: 'FTL-200',
          shortName: 'Warp Fleet',
          title: 'Warp Fleet Rollout',
          description: 'Rollout and CLI chains',
          url: 'https://example.com/FTL-200',
          status: 'active',
          color: '#7D6608',
          totalIssues: 7,
          doneIssues: 0,
        },
      ],
      issues: [
        {
          key: 'FTL-201',
          title: 'Enable sector-3 gate',
          url: 'https://example.com/FTL-201',
          umbrellaKey: 'FTL-200',
          status: 'In Progress',
          completed: false,
          blocksKeys: ['FTL-202', 'FTL-204'],
          blockedByKeys: [],
        },
        {
          key: 'FTL-202',
          title: 'Enable sector-2 gate',
          url: 'https://example.com/FTL-202',
          umbrellaKey: 'FTL-200',
          status: 'In Progress',
          completed: false,
          blocksKeys: ['FTL-203'],
          blockedByKeys: ['FTL-201'],
        },
        {
          key: 'FTL-203',
          title: 'Enable sector-1 gate',
          url: 'https://example.com/FTL-203',
          umbrellaKey: 'FTL-200',
          status: 'In Progress',
          completed: false,
          blocksKeys: [],
          blockedByKeys: ['FTL-202'],
        },
        {
          key: 'FTL-204',
          title: 'Run live campaign across all sectors',
          url: 'https://example.com/FTL-204',
          umbrellaKey: 'FTL-200',
          status: 'In Progress',
          completed: false,
          blocksKeys: [],
          blockedByKeys: ['FTL-201'],
        },
        {
          key: 'FTL-210',
          title: 'Add fleet CLI foundation',
          url: 'https://example.com/FTL-210',
          umbrellaKey: 'FTL-200',
          status: 'In Progress',
          completed: false,
          blocksKeys: ['FTL-211'],
          blockedByKeys: [],
        },
        {
          key: 'FTL-211',
          title: 'Add fleet CLI campaign driver',
          url: 'https://example.com/FTL-211',
          umbrellaKey: 'FTL-200',
          status: 'Todo',
          completed: false,
          blocksKeys: [],
          blockedByKeys: ['FTL-210'],
        },
        {
          key: 'FTL-220',
          title: 'Standalone RFC update',
          url: 'https://example.com/FTL-220',
          umbrellaKey: 'FTL-200',
          status: 'Todo',
          completed: false,
          blocksKeys: [],
          blockedByKeys: [],
        },
      ],
      pullRequests: [
        {
          id: 'starworks/fleet#700',
          repo: 'starworks/fleet',
          repoLabel: 'Fleet',
          number: 700,
          title: 'sector-3 gate on',
          url: 'https://example.com/pr/700',
          issueKey: 'FTL-201',
          isDraft: false,
          headBranch: 'ftl-201',
          baseBranch: 'main',
          mergeable: 'MERGEABLE',
          ciState: 'SUCCESS',
          additions: 10,
          deletions: 2,
          reviewRounds: 1,
          updatedAt: '2026-12-07T12:00:00Z',
          reviews: [],
        },
        {
          id: 'starworks/fleet#701',
          repo: 'starworks/fleet',
          repoLabel: 'Fleet',
          number: 701,
          title: 'sector-2 gate on',
          url: 'https://example.com/pr/701',
          issueKey: 'FTL-202',
          isDraft: false,
          headBranch: 'ftl-202',
          baseBranch: 'main',
          mergeable: 'MERGEABLE',
          ciState: 'SUCCESS',
          additions: 10,
          deletions: 2,
          reviewRounds: 1,
          updatedAt: '2026-12-07T12:00:00Z',
          reviews: [],
        },
        {
          id: 'starworks/fleet#702',
          repo: 'starworks/fleet',
          repoLabel: 'Fleet',
          number: 702,
          title: 'sector-1 gate on',
          url: 'https://example.com/pr/702',
          issueKey: 'FTL-203',
          isDraft: false,
          headBranch: 'ftl-203',
          baseBranch: 'main',
          mergeable: 'MERGEABLE',
          ciState: 'SUCCESS',
          additions: 10,
          deletions: 2,
          reviewRounds: 1,
          updatedAt: '2026-12-07T12:00:00Z',
          reviews: [],
        },
        {
          id: 'starworks/oss#299',
          repo: 'starworks/oss',
          repoLabel: 'OSS',
          number: 299,
          title: 'add fleet CLI foundation',
          url: 'https://example.com/pr/299',
          issueKey: 'FTL-210',
          isDraft: true,
          headBranch: 'ftl-210',
          baseBranch: 'main',
          mergeable: 'MERGEABLE',
          ciState: 'SUCCESS',
          additions: 200,
          deletions: 10,
          reviewRounds: 1,
          updatedAt: '2026-12-07T12:00:00Z',
          reviews: [],
        },
        {
          id: 'starworks/fleet#618',
          repo: 'starworks/fleet',
          repoLabel: 'Fleet',
          number: 618,
          title: 'standalone rfc',
          url: 'https://example.com/pr/618',
          issueKey: 'FTL-220',
          isDraft: true,
          headBranch: 'ftl-220',
          baseBranch: 'main',
          mergeable: 'MERGEABLE',
          ciState: 'SUCCESS',
          additions: 40,
          deletions: 5,
          reviewRounds: 1,
          updatedAt: '2026-12-07T12:00:00Z',
          reviews: [],
        },
      ],
      workspaces: [
        { id: 'ws:204', title: 'wt-ftl-204-campaign', issueKey: 'FTL-204', source: 'cmux' },
        { id: 'ws:211', title: 'ftl-211-cli-campaign', issueKey: 'FTL-211', source: 'cmux' },
      ],
      mode: 'demo',
      sources: ['demo', 'cmux'],
    });

    const u = snap.umbrellas.find((x) => x.key === 'FTL-200')!;
    expect(u.chains).toHaveLength(2);
    expect(u.chains[0].nodes.map((n) => n.prId)).toEqual([
      'starworks/fleet#700',
      'starworks/fleet#701',
      'starworks/fleet#702',
    ]);
    expect(u.chains[0].workspaces?.map((w) => w.issueKey)).toEqual(['FTL-204']);
    expect(u.chains[1].nodes.map((n) => n.prId)).toEqual(['starworks/oss#299']);
    expect(u.chains[1].workspaces?.map((w) => w.issueKey)).toEqual(['FTL-211']);
    expect(u.standalonePrIds).toEqual(['starworks/fleet#618']);
    expect(u.workspaces).toEqual([]);
  });
});
