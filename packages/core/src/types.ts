export type UmbrellaStatus = 'active' | 'parked' | 'deferred' | 'done';

export type ReviewAuthorKind = 'human' | 'bot';

export type RawReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';

export interface PullRequestReview {
  author: string;
  state: RawReviewState;
  submittedAt: string;
  isBot?: boolean;
}

export interface ReviewPolicy {
  botLogins: string[];
  maxReviewRounds: number;
  maxLoc: number;
  staleHours: number;
}

export const DEFAULT_REVIEW_POLICY: ReviewPolicy = {
  botLogins: ['coderabbitai', 'coderabbitai[bot]', 'greptile-apps', 'github-actions[bot]', 'dependabot[bot]'],
  maxReviewRounds: 4,
  maxLoc: 2500,
  staleHours: 24,
};

/**
 * Explicit review precedence (review axis only — separate from PR dependency blocking):
 * - Any CHANGES_REQUESTED overrides approval (even if another reviewer approved).
 * - changes_requested_human / changes_requested_bot / hasChangesRequested (either)
 * - approved_human / approved_bot / isApproved (either, only when zero changes requested)
 */
export interface ReviewStatus {
  primary:
    | 'changes_requested_human'
    | 'changes_requested_bot'
    | 'approved_human'
    | 'approved_bot'
    | 'waiting_review'
    | 'draft';
  hasChangesRequested: boolean;
  changesRequestedByHuman: boolean;
  changesRequestedByBot: boolean;
  isApproved: boolean;
  approvedByHuman: boolean;
  approvedByBot: boolean;
  humanApprovers: string[];
  botApprovers: string[];
  humanRequesters: string[];
  botRequesters: string[];
}

export interface ConvergenceStatus {
  converging: boolean;
  reasons: string[];
}

export interface RawIssue {
  key: string;
  title: string;
  url: string;
  umbrellaKey: string;
  status: string;
  completed: boolean;
  canceled?: boolean;
  blocksKeys: string[];
  blockedByKeys: string[];
}

export interface RawUmbrella {
  key: string;
  shortName: string;
  title: string;
  description: string;
  url: string;
  status: UmbrellaStatus;
  color: string;
  totalIssues: number;
  doneIssues: number;
  metadata?: Record<string, string>;
}

export interface RawPullRequest {
  id: string;
  repo: string;
  repoLabel?: string;
  number: number;
  title: string;
  url: string;
  issueKey?: string;
  issueUrl?: string;
  umbrellaKey: string;
  isDraft: boolean;
  headBranch: string;
  baseBranch: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  ciState: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'UNKNOWN';
  additions: number;
  deletions: number;
  reviewRounds: number;
  updatedAt: string;
  reviews: PullRequestReview[];
}

export interface PullRequestNode extends RawPullRequest {
  label: string;
  loc: number;
  reviewStatus: ReviewStatus;
  convergence: ConvergenceStatus;
  /** True when other open PRs or issues are waiting on this PR to merge. */
  isBlockingDownstream: boolean;
  /** True when this PR is waiting on at least one upstream open PR to merge first. */
  isBlockedByPr: boolean;
  blocksPrIds: string[];
  blockedByPrIds: string[];
  blocksIssueKeys: string[];
  stackParentId?: string;
}

export interface DependencyChain {
  id: string;
  umbrellaKey: string;
  label: string;
  rootBlockerId: string;
  nodes: Array<{
    prId: string;
    depth: number;
  }>;
}

export interface UmbrellaCounts {
  totalPrs: number;
  mergedPrs: number;
  openPrs: number;
  approved: number;
  approvedHuman: number;
  approvedBot: number;
  changesRequested: number;
  changesRequestedHuman: number;
  changesRequestedBot: number;
  waitingReview: number;
  draft: number;
  blockingDownstream: number;
  blockedByPr: number;
  notConverging: number;
  ciFailing: number;
  mergeConflicts: number;
}

export interface UmbrellaNode extends RawUmbrella {
  counts: UmbrellaCounts;
  chains: DependencyChain[];
  standalonePrIds: string[];
  prs: Record<string, PullRequestNode>;
}

export interface PortfolioSnapshot {
  generatedAt: string;
  mode: 'live' | 'demo';
  sources: string[];
  umbrellas: UmbrellaNode[];
}
