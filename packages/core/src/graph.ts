import { classifyReviewState, evaluateConvergence } from './review.js';
import {
  DEFAULT_REVIEW_POLICY,
  DependencyChain,
  PortfolioSnapshot,
  PullRequestNode,
  RawIssue,
  RawPullRequest,
  RawUmbrella,
  ReviewPolicy,
  UmbrellaCounts,
  UmbrellaNode,
} from './types.js';

export interface BuildGraphInput {
  umbrellas: RawUmbrella[];
  issues: RawIssue[];
  pullRequests: RawPullRequest[];
  mode: 'live' | 'demo';
  sources: string[];
  policy?: ReviewPolicy;
  nowMs?: number;
}

export function buildPortfolioSnapshot(input: BuildGraphInput): PortfolioSnapshot {
  const policy = input.policy ?? DEFAULT_REVIEW_POLICY;
  const nowMs = input.nowMs ?? Date.now();

  const issueByKey = new Map(input.issues.map((i) => [i.key, i]));

  // Enrich all PRs first
  const prNodes: PullRequestNode[] = input.pullRequests.map((pr) => {
    const reviewStatus = classifyReviewState(pr.reviews, pr.isDraft, policy);
    const convergence = evaluateConvergence(pr, reviewStatus, policy, nowMs);
    const label = pr.repoLabel ? `${pr.repoLabel} PR #${pr.number}` : `PR #${pr.number}`;
    const issue = pr.issueKey ? issueByKey.get(pr.issueKey) : undefined;
    return {
      ...pr,
      label,
      loc: pr.additions + pr.deletions,
      reviewStatus,
      convergence,
      isBlockingDownstream: false,
      isBlockedByPr: false,
      blocksPrIds: [],
      blockedByPrIds: [],
      blocksIssueKeys: issue ? [...issue.blocksKeys] : [],
    };
  });

  const prById = new Map(prNodes.map((p) => [p.id, p]));
  const prByHead = new Map<string, PullRequestNode>();
  const prsByIssue = new Map<string, PullRequestNode[]>();

  for (const p of prNodes) {
    prByHead.set(`${p.repo}:${p.headBranch}`, p);
    if (p.issueKey) {
      const list = prsByIssue.get(p.issueKey) ?? [];
      list.push(p);
      prsByIssue.set(p.issueKey, list);
    }
  }

  // Build deterministic edges: GitHub baseBranch stack + IssueTracker blocks/blockedBy
  for (const p of prNodes) {
    if (p.baseBranch !== 'main' && p.baseBranch !== 'master') {
      const parent = prByHead.get(`${p.repo}:${p.baseBranch}`);
      if (parent && parent.id !== p.id) {
        p.stackParentId = parent.id;
        if (!p.blockedByPrIds.includes(parent.id)) p.blockedByPrIds.push(parent.id);
        if (!parent.blocksPrIds.includes(p.id)) parent.blocksPrIds.push(p.id);
      }
    }

    for (const targetIssueKey of p.blocksIssueKeys) {
      const targetPrs = prsByIssue.get(targetIssueKey) ?? [];
      for (const child of targetPrs) {
        if (child.id === p.id) continue;
        if (!p.blocksPrIds.includes(child.id)) p.blocksPrIds.push(child.id);
        if (!child.blockedByPrIds.includes(p.id)) child.blockedByPrIds.push(p.id);
      }
    }
  }

  for (const p of prNodes) {
    p.isBlockingDownstream = p.blocksPrIds.length > 0 || p.blocksIssueKeys.length > 0;
    p.isBlockedByPr = p.blockedByPrIds.length > 0;
  }

  // Group into umbrellas and build topological dependency chains per umbrella
  const umbrellas: UmbrellaNode[] = input.umbrellas.map((u) => {
    const uPrs = prNodes.filter((p) => p.umbrellaKey === u.key);
    const uPrMap = new Map(uPrs.map((p) => [p.id, p]));

    const childrenMap = new Map<string, string[]>();
    const hasLocalParent = new Set<string>();

    for (const p of uPrs) {
      childrenMap.set(p.id, []);
    }

    for (const p of uPrs) {
      let parentId: string | undefined;
      if (p.stackParentId && uPrMap.has(p.stackParentId)) {
        parentId = p.stackParentId;
      } else {
        parentId = p.blockedByPrIds.find((bid) => uPrMap.has(bid));
      }
      if (parentId && parentId !== p.id) {
        childrenMap.get(parentId)!.push(p.id);
        hasLocalParent.add(p.id);
      }
    }

    const roots = uPrs
      .filter((p) => !hasLocalParent.has(p.id))
      .sort((a, b) => {
        const aKids = childrenMap.get(a.id)!.length > 0 ? 0 : 1;
        const bKids = childrenMap.get(b.id)!.length > 0 ? 0 : 1;
        if (aKids !== bKids) return aKids - bKids;
        if (a.isBlockingDownstream !== b.isBlockingDownstream) return a.isBlockingDownstream ? -1 : 1;
        return a.number - b.number;
      });

    const chains: DependencyChain[] = [];
    const standalonePrIds: string[] = [];
    const visited = new Set<string>();
    let chainIdx = 1;

    function dfs(id: string, depth: number, out: Array<{ prId: string; depth: number }>) {
      if (visited.has(id)) return;
      visited.add(id);
      out.push({ prId: id, depth });
      const kids = (childrenMap.get(id) ?? []).slice().sort((a, b) => {
        const pa = prById.get(a)!;
        const pb = prById.get(b)!;
        return pa.number - pb.number;
      });
      for (const kid of kids) dfs(kid, depth + 1, out);
    }

    for (const root of roots) {
      const nodes: Array<{ prId: string; depth: number }> = [];
      dfs(root.id, 0, nodes);
      if (nodes.length > 1) {
        chains.push({
          id: `${u.key}-chain-${chainIdx}`,
          umbrellaKey: u.key,
          label: `Chain ${chainIdx}: ${root.label} (${nodes.length} PRs)`,
          rootBlockerId: root.id,
          nodes,
        });
        chainIdx += 1;
      } else {
        standalonePrIds.push(root.id);
      }
    }

    // Cycle fallback so no PR is ever dropped
    for (const p of uPrs) {
      if (!visited.has(p.id)) {
        standalonePrIds.push(p.id);
      }
    }

    const counts: UmbrellaCounts = {
      totalPrs: u.doneIssues + uPrs.length,
      mergedPrs: u.doneIssues,
      openPrs: uPrs.length,
      approved: uPrs.filter((p) => p.reviewStatus.isApproved).length,
      approvedHuman: uPrs.filter((p) => p.reviewStatus.approvedByHuman).length,
      approvedBot: uPrs.filter((p) => p.reviewStatus.approvedByBot).length,
      changesRequested: uPrs.filter((p) => p.reviewStatus.hasChangesRequested).length,
      changesRequestedHuman: uPrs.filter((p) => p.reviewStatus.changesRequestedByHuman).length,
      changesRequestedBot: uPrs.filter((p) => p.reviewStatus.changesRequestedByBot).length,
      waitingReview: uPrs.filter((p) => p.reviewStatus.primary === 'waiting_review').length,
      draft: uPrs.filter((p) => p.reviewStatus.primary === 'draft').length,
      blockingDownstream: uPrs.filter((p) => p.isBlockingDownstream).length,
      blockedByPr: uPrs.filter((p) => p.isBlockedByPr).length,
      notConverging: uPrs.filter((p) => !p.convergence.converging).length,
      ciFailing: uPrs.filter((p) => p.ciState === 'FAILURE').length,
      mergeConflicts: uPrs.filter((p) => p.mergeable === 'CONFLICTING').length,
    };

    const prsRecord: Record<string, PullRequestNode> = {};
    for (const p of uPrs) prsRecord[p.id] = p;

    return {
      ...u,
      counts,
      chains,
      standalonePrIds,
      prs: prsRecord,
    };
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    mode: input.mode,
    sources: input.sources,
    umbrellas,
  };
}
