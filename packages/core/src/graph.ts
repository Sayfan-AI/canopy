import { classifyReviewState, evaluateConvergence } from './review.js';
import {
  AttentionItem,
  ChainMetadata,
  DEFAULT_REVIEW_POLICY,
  DependencyChain,
  PortfolioSnapshot,
  PullRequestNode,
  RawIssue,
  RawPullRequest,
  RawUmbrella,
  RawWorkspace,
  ReviewPolicy,
  UmbrellaCounts,
  UmbrellaNode,
  WorkspaceLeaf,
} from './types.js';

export const ADHOC_UMBRELLA_KEY = '__adhoc__';

export interface BuildGraphInput {
  umbrellas: RawUmbrella[];
  issues: RawIssue[];
  pullRequests: RawPullRequest[];
  workspaces?: RawWorkspace[];
  mode: 'live' | 'demo';
  sources: string[];
  policy?: ReviewPolicy;
  chainMeta?: Record<string, ChainMetadata>;
  attention?: AttentionItem[];
  nowMs?: number;
}

function hoursBetween(iso: string | undefined, nowMs: number): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((nowMs - parsed) / (1000 * 60 * 60)));
}

export function buildPortfolioSnapshot(input: BuildGraphInput): PortfolioSnapshot {
  const policy = input.policy ?? DEFAULT_REVIEW_POLICY;
  const nowMs = input.nowMs ?? Date.now();
  const chainMeta = input.chainMeta ?? {};

  const umbrellaKeys = new Set(input.umbrellas.map((u) => u.key));
  const issueByKey = new Map(input.issues.map((i) => [i.key, i]));

  // Enrich all PRs first; PRs with missing or unknown umbrellaKey land in __adhoc__
  const prNodes: PullRequestNode[] = input.pullRequests.map((pr) => {
    const issue = pr.issueKey ? issueByKey.get(pr.issueKey) : undefined;
    const rawUmbKey = pr.umbrellaKey ?? issue?.umbrellaKey;
    const resolvedUmbKey = rawUmbKey && umbrellaKeys.has(rawUmbKey) ? rawUmbKey : ADHOC_UMBRELLA_KEY;

    const reviewStatus = classifyReviewState(pr.reviews, pr.isDraft, policy);
    const convergence = evaluateConvergence(pr, reviewStatus, policy, nowMs);
    const label = pr.repoLabel ? `${pr.repoLabel} PR #${pr.number}` : `PR #${pr.number}`;

    return {
      ...pr,
      umbrellaKey: resolvedUmbKey,
      label,
      loc: pr.additions + pr.deletions,
      reviewStatus,
      convergence,
      readyToMerge: false,
      waitingHours: hoursBetween(pr.updatedAt, nowMs),
      ageHours: hoursBetween(pr.createdAt ?? pr.updatedAt, nowMs),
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
    p.readyToMerge =
      !p.isDraft &&
      p.reviewStatus.approvedByHuman &&
      !p.reviewStatus.hasChangesRequested &&
      p.ciState === 'SUCCESS' &&
      !p.isBlockedByPr &&
      (p.unresolvedThreads ?? 0) === 0;
  }

  // Include synthetic Ad-hoc PRs umbrella when any open PR has no tracked umbrella
  const allUmbrellas: RawUmbrella[] = [...input.umbrellas];
  const adhocPrs = prNodes.filter((p) => p.umbrellaKey === ADHOC_UMBRELLA_KEY);
  if (adhocPrs.length > 0) {
    allUmbrellas.push({
      key: ADHOC_UMBRELLA_KEY,
      shortName: 'Ad-hoc PRs',
      title: 'Ad-hoc & Unassigned PRs',
      description: 'Open pull requests not attached to a tracked umbrella issue.',
      url: '',
      status: 'active',
      color: '#7A796F',
      totalIssues: adhocPrs.length,
      doneIssues: 0,
      isSynthetic: true,
    });
  }

  // Group into umbrellas and build hybrid chains (middle-level issues + inferred stacks)
  const umbrellas: UmbrellaNode[] = allUmbrellas.map((u) => {
    const uPrs = prNodes.filter((p) => p.umbrellaKey === u.key);
    const uPrMap = new Map(uPrs.map((p) => [p.id, p]));

    const childrenMap = new Map<string, string[]>();
    const hasLocalParent = new Set<string>();
    for (const p of uPrs) childrenMap.set(p.id, []);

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

    const chains: DependencyChain[] = [];
    const standalonePrIds: string[] = [];
    const visited = new Set<string>();
    let chainIdx = 1;

    function topoOrderSubset(subset: PullRequestNode[]): Array<{ prId: string; depth: number }> {
      const subsetIds = new Set(subset.map((p) => p.id));
      const localHasParent = new Set<string>();
      for (const p of subset) {
        const par =
          (p.stackParentId && subsetIds.has(p.stackParentId) ? p.stackParentId : undefined) ??
          p.blockedByPrIds.find((b) => subsetIds.has(b));
        if (par && par !== p.id) localHasParent.add(p.id);
      }
      const subRoots = subset
        .filter((p) => !localHasParent.has(p.id))
        .sort((a, b) => a.number - b.number);
      const out: Array<{ prId: string; depth: number }> = [];
      const seen = new Set<string>();
      function walk(id: string, depth: number) {
        if (seen.has(id) || !subsetIds.has(id)) return;
        seen.add(id);
        out.push({ prId: id, depth });
        const kids = (childrenMap.get(id) ?? [])
          .filter((k) => subsetIds.has(k))
          .sort((a, b) => prById.get(a)!.number - prById.get(b)!.number);
        for (const kid of kids) walk(kid, depth + 1);
      }
      for (const r of subRoots) walk(r.id, 0);
      for (const p of subset) {
        if (!seen.has(p.id)) walk(p.id, 0);
      }
      return out;
    }

    // 1. Explicit middle-level chain issues (Grandad umbrella -> Dad chain issue -> Child PRs)
    const middleIssues = input.issues.filter(
      (i) => i.umbrellaKey === u.key && i.parentIssueKey === u.key,
    );
    for (const mid of middleIssues) {
      const childIssueKeys = new Set(
        input.issues.filter((i) => i.parentIssueKey === mid.key).map((i) => i.key),
      );
      if (childIssueKeys.size === 0) continue;
      const memberPrs = uPrs.filter((p) => p.issueKey && childIssueKeys.has(p.issueKey));
      if (memberPrs.length === 0) continue;

      const ordered = topoOrderSubset(memberPrs);
      for (const n of ordered) visited.add(n.prId);
      const rootId = ordered[0].prId;
      const chainId = `${u.key}-issue-${mid.key}`;
      const meta = chainMeta[chainId] ?? chainMeta[rootId];

      chains.push({
        id: chainId,
        umbrellaKey: u.key,
        label: meta?.title ?? mid.title,
        title: meta?.title ?? mid.title,
        description: meta?.description ?? mid.description,
        issueKey: mid.key,
        issueUrl: mid.url,
        rootBlockerId: rootId,
        nodes: ordered,
      });
      chainIdx += 1;
    }

    // 2. Auto-inferred chains from baseBranch / blocks edges for remaining PRs
    const remainingPrs = uPrs.filter((p) => !visited.has(p.id));
    const roots = remainingPrs
      .filter((p) => !hasLocalParent.has(p.id))
      .sort((a, b) => {
        const aKids = childrenMap.get(a.id)!.length > 0 ? 0 : 1;
        const bKids = childrenMap.get(b.id)!.length > 0 ? 0 : 1;
        if (aKids !== bKids) return aKids - bKids;
        if (a.isBlockingDownstream !== b.isBlockingDownstream) return a.isBlockingDownstream ? -1 : 1;
        return a.number - b.number;
      });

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
        const chainId = `${u.key}-chain-${chainIdx}`;
        const meta = chainMeta[chainId] ?? chainMeta[root.id];
        const defaultLabel = `Chain ${chainIdx}: ${root.label} (${nodes.length} PRs)`;
        chains.push({
          id: chainId,
          umbrellaKey: u.key,
          label: meta?.title ? `${meta.title} (${nodes.length} PRs)` : defaultLabel,
          title: meta?.title,
          description: meta?.description,
          issueKey: meta?.issueKey,
          issueUrl: meta?.issueUrl,
          rootBlockerId: root.id,
          nodes,
        });
        chainIdx += 1;
      } else if (nodes.length === 1) {
        standalonePrIds.push(root.id);
      }
    }

    // Cycle fallback so no PR is ever dropped
    for (const p of uPrs) {
      if (!visited.has(p.id)) {
        standalonePrIds.push(p.id);
      }
    }

    // Non-PR workspaces whose Linear/tracker issue belongs to this umbrella
    const seenWorkspaceIssues = new Set<string>();
    const uWorkspaces: WorkspaceLeaf[] = [];
    for (const ws of input.workspaces ?? []) {
      const issueKey = ws.issueKey.toUpperCase();
      if (issueKey === u.key || seenWorkspaceIssues.has(issueKey)) continue;
      if ((prsByIssue.get(issueKey)?.length ?? 0) > 0) continue;
      const issue = issueByKey.get(issueKey);
      if (!issue || issue.umbrellaKey !== u.key) continue;
      seenWorkspaceIssues.add(issueKey);
      uWorkspaces.push({
        id: ws.id,
        title: ws.title,
        issueKey,
        issueTitle: issue.title,
        issueUrl: issue.url,
        issueState: issue.status,
        umbrellaKey: u.key,
        cwd: ws.cwd,
        source: ws.source,
      });
    }
    uWorkspaces.sort((a, b) => a.issueKey.localeCompare(b.issueKey));

    // Attach workspace leaves to mid-level chains if their issue is a child of that chain's issue
    for (const chain of chains) {
      if (!chain.issueKey) continue;
      const matched = uWorkspaces
        .filter((ws) => issueByKey.get(ws.issueKey)?.parentIssueKey === chain.issueKey)
        .map((ws) => ws.id);
      if (matched.length > 0) chain.workspaceIds = matched;
    }

    const counts: UmbrellaCounts = {
      totalPrs: u.doneIssues + uPrs.length,
      mergedPrs: u.doneIssues,
      openPrs: uPrs.length,
      workspaces: uWorkspaces.length,
      readyToMerge: uPrs.filter((p) => p.readyToMerge).length,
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
      workspaces: uWorkspaces,
    };
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    mode: input.mode,
    sources: input.sources,
    umbrellas,
    attention: input.attention ?? [],
  };
}
