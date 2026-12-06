import {
  ConvergenceStatus,
  DEFAULT_REVIEW_POLICY,
  PullRequestReview,
  RawPullRequest,
  ReviewPolicy,
  ReviewStatus,
} from './types.js';

export function isBotLogin(login: string, policy: ReviewPolicy = DEFAULT_REVIEW_POLICY): boolean {
  const normalized = login.toLowerCase();
  if (normalized.endsWith('[bot]')) return true;
  return policy.botLogins.some((b) => b.toLowerCase() === normalized);
}

/**
 * Deterministic review classification (review axis only).
 * Precedence:
 * 1. Latest review per reviewer wins for that reviewer.
 * 2. Any CHANGES_REQUESTED (human or bot) overrides any approval -> changes_requested_*.
 * 3. Otherwise, if draft -> draft.
 * 4. Otherwise, human approval -> approved_human; bot-only approval -> approved_bot.
 * 5. Otherwise -> waiting_review.
 */
export function classifyReviewState(
  reviews: PullRequestReview[],
  isDraft: boolean,
  policy: ReviewPolicy = DEFAULT_REVIEW_POLICY,
): ReviewStatus {
  const latestByAuthor = new Map<string, PullRequestReview>();
  for (const r of reviews) {
    if (r.state === 'COMMENTED' || r.state === 'DISMISSED') continue;
    const prev = latestByAuthor.get(r.author);
    if (!prev || r.submittedAt >= prev.submittedAt) {
      latestByAuthor.set(r.author, r);
    }
  }

  const humanApprovers: string[] = [];
  const botApprovers: string[] = [];
  const humanRequesters: string[] = [];
  const botRequesters: string[] = [];

  for (const r of latestByAuthor.values()) {
    const bot = r.isBot ?? isBotLogin(r.author, policy);
    if (r.state === 'CHANGES_REQUESTED') {
      if (bot) botRequesters.push(r.author);
      else humanRequesters.push(r.author);
    } else if (r.state === 'APPROVED') {
      if (bot) botApprovers.push(r.author);
      else humanApprovers.push(r.author);
    }
  }

  const changesRequestedByHuman = humanRequesters.length > 0;
  const changesRequestedByBot = botRequesters.length > 0;
  const hasChangesRequested = changesRequestedByHuman || changesRequestedByBot;

  // Approval + CHANGES_REQUESTED => changes requested wins (isApproved stays false)
  const approvedByHuman = !hasChangesRequested && humanApprovers.length > 0;
  const approvedByBot = !hasChangesRequested && botApprovers.length > 0;
  const isApproved = approvedByHuman || approvedByBot;

  let primary: ReviewStatus['primary'];
  if (changesRequestedByHuman) primary = 'changes_requested_human';
  else if (changesRequestedByBot) primary = 'changes_requested_bot';
  else if (isDraft) primary = 'draft';
  else if (approvedByHuman) primary = 'approved_human';
  else if (approvedByBot) primary = 'approved_bot';
  else primary = 'waiting_review';

  return {
    primary,
    hasChangesRequested,
    changesRequestedByHuman,
    changesRequestedByBot,
    isApproved,
    approvedByHuman,
    approvedByBot,
    humanApprovers: humanApprovers.sort(),
    botApprovers: botApprovers.sort(),
    humanRequesters: humanRequesters.sort(),
    botRequesters: botRequesters.sort(),
  };
}

export function evaluateConvergence(
  pr: RawPullRequest,
  reviewStatus: ReviewStatus,
  policy: ReviewPolicy = DEFAULT_REVIEW_POLICY,
  nowMs: number = Date.now(),
): ConvergenceStatus {
  // An approved PR with no active change requests has already converged.
  if (reviewStatus.isApproved && !reviewStatus.hasChangesRequested) {
    return { converging: true, reasons: [] };
  }

  const reasons: string[] = [];
  const loc = pr.additions + pr.deletions;

  if (pr.reviewRounds >= policy.maxReviewRounds) {
    reasons.push(`${pr.reviewRounds} review rounds (>= ${policy.maxReviewRounds})`);
  }
  if (loc > policy.maxLoc) {
    reasons.push(`${loc.toLocaleString('en-US')} LOC (> ${policy.maxLoc.toLocaleString('en-US')})`);
  }
  if (reviewStatus.changesRequestedByBot && reviewStatus.humanApprovers.length > 0) {
    reasons.push('Bot changes requested after human approval');
  }
  const updatedMs = Date.parse(pr.updatedAt);
  if (!Number.isNaN(updatedMs)) {
    const ageHours = (nowMs - updatedMs) / (1000 * 60 * 60);
    if (!pr.isDraft && ageHours >= policy.staleHours && !reviewStatus.isApproved) {
      reasons.push(`No update for ${Math.floor(ageHours)}h`);
    }
  }

  return {
    converging: reasons.length === 0,
    reasons,
  };
}
