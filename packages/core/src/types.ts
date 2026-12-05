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
 * Explicit review precedence:
 * - Any CHANGES_REQUESTED overrides approval (even if another reviewer approved).
 * - blocked_by_human / blocked_by_bot / isBlocked (either)
 * - approved_human / approved_bot / isApproved (either, only when not blocked)
 */
export interface ReviewStatus {
  primary:
    | 'blocked_by_human'
    | 'blocked_by_bot'
    | 'approved_human'
    | 'approved_bot'
    | 'waiting_review'
    | 'draft';
  isBlocked: boolean;
  blockedByHuman: boolean;
  blockedByBot: boolean;
  isApproved: boolean;
  approvedByHuman: boolean;
  approvedByBot: boolean;
  humanApprovers: string[];
  botApprovers: string[];
  humanBlockers: string[];
  botBlockers: string[];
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
  isBlocker: boolean;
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
  blocked: number;
  blockedHuman: number;
  blockedBot: number;
  waitingReview: number;
  draft: number;
  notConverging: number;
  blockers: number;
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
