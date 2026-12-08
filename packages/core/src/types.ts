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

export interface ChainMetadata {
  title?: string;
  description?: string;
  issueKey?: string;
  issueUrl?: string;
}

export interface RawIssue {
  key: string;
  title: string;
  description?: string;
  url: string;
  umbrellaKey: string;
  /** Optional middle-level parent issue (Grandad -> Dad -> Child). */
  parentIssueKey?: string;
  status: string;
  completed: boolean;
  canceled?: boolean;
  blocksKeys: string[];
  blockedByKeys: string[];
  /** Explicit PR URLs attached to this issue in the tracker (takes precedence over branch-name matching). */
  linkedPrUrls?: string[];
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
  /** True for the synthetic Ad-hoc / No Umbrella bucket. */
  isSynthetic?: boolean;
  metadata?: Record<string, string>;
}

export interface RawPullRequest {
  id: string;
  repo: string;
  repoLabel?: string;
  number: number;
  title: string;
  url: string;
  author?: string;
  issueKey?: string;
  issueUrl?: string;
  /** Optional direct URL to the PR's review discussion thread (e.g. Slack review channel). */
  reviewThreadUrl?: string;
  /** Optional: PRs without a matching umbrella land in the synthetic Ad-hoc PRs umbrella. */
  umbrellaKey?: string;
  isDraft: boolean;
  headBranch: string;
  baseBranch: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  ciState: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'UNKNOWN';
  /** Names of non-required / non-blocking CI checks that failed (informational; does not mark ciState as FAILURE). */
  nonBlockingCiFailures?: string[];
  additions: number;
  deletions: number;
  reviewRounds: number;
  unresolvedThreads?: number;
  requestedReviewers?: string[];
  createdAt?: string;
  updatedAt: string;
  reviews: PullRequestReview[];
}

export interface PullRequestNode extends RawPullRequest {
  umbrellaKey: string;
  label: string;
  loc: number;
  reviewStatus: ReviewStatus;
  convergence: ConvergenceStatus;
  /** True when human-approved, no changes requested, CI green, zero unresolved threads, and not blocked by an upstream PR. */
  readyToMerge: boolean;
  waitingHours: number;
  ageHours: number;
  /** True when other open PRs or issues are waiting on this PR to merge. */
  isBlockingDownstream: boolean;
  /** True when this PR is waiting on at least one upstream open PR to merge first. */
  isBlockedByPr: boolean;
  blocksPrIds: string[];
  blockedByPrIds: string[];
  blocksIssueKeys: string[];
  stackParentId?: string;
}

export interface RawWorkspace {
  id: string;
  title: string;
  issueKey: string;
  cwd?: string;
  source: string;
}

export interface WorkspaceLeaf {
  id: string;
  title: string;
  issueKey: string;
  issueTitle: string;
  issueUrl?: string;
  issueState: string;
  umbrellaKey: string;
  cwd?: string;
  source: string;
}

export interface DependencyChain {
  id: string;
  umbrellaKey: string;
  label: string;
  title?: string;
  description?: string;
  issueKey?: string;
  issueUrl?: string;
  rootBlockerId: string;
  nodes: Array<{
    prId: string;
    depth: number;
  }>;
  workspaceIds?: string[];
  workspaces?: WorkspaceLeaf[];
}

export interface UmbrellaCounts {
  totalPrs: number;
  mergedPrs: number;
  openPrs: number;
  workspaces: number;
  readyToMerge: number;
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
  workspaces: WorkspaceLeaf[];
}

export interface AttentionItem {
  id: string;
  /** Short source/tool label, e.g. "cmux", "claude", "codex". */
  source: string;
  /** Workspace or session identifier, e.g. "workspace:45 · ftl-104". */
  session: string;
  /** One-line reason the session is waiting on the human. */
  summary: string;
  umbrellaKey?: string;
  prId?: string;
  url?: string;
  since: string;
}

export interface PortfolioSnapshot {
  generatedAt: string;
  mode: 'live' | 'demo';
  sources: string[];
  umbrellas: UmbrellaNode[];
  attention: AttentionItem[];
}

export type CanopyTransitionType =
  | 'pr.ready_to_merge'
  | 'pr.changes_requested'
  | 'pr.ci_failed'
  | 'pr.not_converging'
  | 'pr.merged_or_closed'
  | 'attention.added';

export interface CanopyTransitionEvent {
  id: string;
  type: CanopyTransitionType;
  timestamp: string;
  umbrellaKey?: string;
  prId?: string;
  prLabel?: string;
  issueKey?: string;
  url?: string;
  summary: string;
  details?: Record<string, unknown>;
}
