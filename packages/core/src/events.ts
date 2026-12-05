import type {
  CanopyTransitionEvent,
  PortfolioSnapshot,
  PullRequestNode,
} from './types.js';

interface IndexedPr {
  umbrellaKey: string;
  pr: PullRequestNode;
}

function indexPrs(snapshot: PortfolioSnapshot): Map<string, IndexedPr> {
  const map = new Map<string, IndexedPr>();
  for (const u of snapshot.umbrellas) {
    for (const pr of Object.values(u.prs)) {
      map.set(pr.id, { umbrellaKey: u.key, pr });
    }
  }
  return map;
}

/**
 * Deterministically computes meaningful state transitions between two snapshots.
 * Returns an empty array when `prev` is null (initial boot) so subscribers aren't
 * flooded with pre-existing state on startup.
 */
export function diffSnapshots(
  prev: PortfolioSnapshot | null,
  next: PortfolioSnapshot,
): CanopyTransitionEvent[] {
  if (!prev) return [];

  const events: CanopyTransitionEvent[] = [];
  const ts = next.generatedAt;
  let seq = 0;
  const nextId = (type: string, key: string) => `${ts}:${type}:${key}:${++seq}`;

  const prevPrs = indexPrs(prev);
  const nextPrs = indexPrs(next);

  for (const [prId, { umbrellaKey, pr }] of nextPrs.entries()) {
    const old = prevPrs.get(prId)?.pr;

    // 1. Became ready to merge
    if (pr.readyToMerge && (!old || !old.readyToMerge)) {
      events.push({
        id: nextId('pr.ready_to_merge', prId),
        type: 'pr.ready_to_merge',
        timestamp: ts,
        umbrellaKey,
        prId: pr.id,
        prLabel: pr.label,
        issueKey: pr.issueKey,
        url: pr.url,
        summary: `${pr.label} is now ready to merge`,
        details: {
          humanApprovers: pr.reviewStatus.humanApprovers,
          blocksPrIds: pr.blocksPrIds,
        },
      });
    }

    // 2. Changes requested newly appeared
    if (pr.reviewStatus.hasChangesRequested && (!old || !old.reviewStatus.hasChangesRequested)) {
      events.push({
        id: nextId('pr.changes_requested', prId),
        type: 'pr.changes_requested',
        timestamp: ts,
        umbrellaKey,
        prId: pr.id,
        prLabel: pr.label,
        issueKey: pr.issueKey,
        url: pr.url,
        summary: `Changes requested on ${pr.label}`,
        details: {
          humanRequesters: pr.reviewStatus.humanRequesters,
          botRequesters: pr.reviewStatus.botRequesters,
        },
      });
    }

    // 3. CI transitioned to FAILURE
    if (pr.ciState === 'FAILURE' && (!old || old.ciState !== 'FAILURE')) {
      events.push({
        id: nextId('pr.ci_failed', prId),
        type: 'pr.ci_failed',
        timestamp: ts,
        umbrellaKey,
        prId: pr.id,
        prLabel: pr.label,
        issueKey: pr.issueKey,
        url: pr.url,
        summary: `CI failing on ${pr.label}`,
      });
    }

    // 4. Convergence flipped to not converging
    if (!pr.convergence.converging && (!old || old.convergence.converging)) {
      events.push({
        id: nextId('pr.not_converging', prId),
        type: 'pr.not_converging',
        timestamp: ts,
        umbrellaKey,
        prId: pr.id,
        prLabel: pr.label,
        issueKey: pr.issueKey,
        url: pr.url,
        summary: `${pr.label} is not converging: ${pr.convergence.reasons.join('; ')}`,
        details: { reasons: pr.convergence.reasons },
      });
    }
  }

  // 5. Previously open PR disappeared (merged or closed)
  for (const [prId, { umbrellaKey, pr }] of prevPrs.entries()) {
    if (!nextPrs.has(prId)) {
      events.push({
        id: nextId('pr.merged_or_closed', prId),
        type: 'pr.merged_or_closed',
        timestamp: ts,
        umbrellaKey,
        prId: pr.id,
        prLabel: pr.label,
        issueKey: pr.issueKey,
        url: pr.url,
        summary: `${pr.label} merged or closed`,
        details: { unblockedPrIds: pr.blocksPrIds },
      });
    }
  }

  // 6. New attention items waiting on human
  const prevAttentionIds = new Set((prev.attention ?? []).map((a) => a.id));
  for (const item of next.attention ?? []) {
    if (!prevAttentionIds.has(item.id)) {
      events.push({
        id: nextId('attention.added', item.id),
        type: 'attention.added',
        timestamp: ts,
        umbrellaKey: item.umbrellaKey,
        prId: item.prId,
        summary: `[${item.source} ${item.session}] ${item.summary}`,
        details: {
          attentionId: item.id,
          source: item.source,
          session: item.session,
        },
      });
    }
  }

  return events;
}
