import { createHmac, timingSafeEqual } from 'node:crypto';
import { PortfolioEngine } from './sync.js';

export function verifyHmacSha256(rawBody: string, signatureHeader: string | undefined, secret: string | undefined): boolean {
  if (!secret) return true;
  if (!signatureHeader) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function handleGitHubWebhook(
  engine: PortfolioEngine,
  eventType: string,
  payload: Record<string, any>,
): Promise<{ handled: boolean; action: string }> {
  if (eventType === 'pull_request_review' && payload.pull_request && payload.review) {
    const repo = payload.repository?.full_name ?? '';
    const prId = `${repo}#${payload.pull_request.number}`;
    const state = String(payload.review.state || '').toUpperCase();
    if (['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'].includes(state)) {
      const userType = payload.review.user?.type;
      await engine.applyPullRequestReview(prId, {
        author: payload.review.user?.login ?? 'unknown',
        state: state as any,
        submittedAt: payload.review.submitted_at ?? new Date().toISOString(),
        isBot: userType === 'Bot' ? true : undefined,
      });
      return { handled: true, action: `review:${prId}:${state}` };
    }
  }

  if (eventType === 'pull_request' && payload.pull_request) {
    const repo = payload.repository?.full_name ?? '';
    const prId = `${repo}#${payload.pull_request.number}`;
    if (payload.action === 'closed') {
      await engine.applyPullRequestRemove(prId);
      return { handled: true, action: `closed:${prId}` };
    }
    await engine.fullSync();
    return { handled: true, action: `pr:${payload.action}:${prId}` };
  }

  return { handled: false, action: `ignored:${eventType}` };
}

export async function handleLinearWebhook(
  engine: PortfolioEngine,
  payload: Record<string, any>,
): Promise<{ handled: boolean; action: string }> {
  const type = String(payload.type || '');
  if (type === 'Issue' || type === 'IssueRelation') {
    await engine.fullSync();
    return { handled: true, action: `linear:${type}:${payload.action || 'update'}` };
  }
  return { handled: false, action: `ignored:${type}` };
}
