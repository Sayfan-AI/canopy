import type { CodeHostAdapter, PullRequestReview, RawIssue, RawPullRequest } from '@canopy/core';
import type { CanopyRepoConfig } from '../config.js';

interface GitHubAdapterOptions {
  token: string;
  repos: Array<string | CanopyRepoConfig>;
  author?: string;
}

const PR_QUERY = `
query OpenPrs($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 60, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        body
        isDraft
        headRefName
        baseRefName
        mergeable
        additions
        deletions
        createdAt
        updatedAt
        author { login }
        reviewRequests(first: 20) {
          nodes {
            requestedReviewer {
              ... on User { login }
              ... on Team { name }
            }
          }
        }
        reviews(last: 50) {
          nodes {
            state
            submittedAt
            author {
              __typename
              login
            }
          }
        }
        reviewThreads(first: 100) {
          nodes {
            isResolved
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
              }
            }
          }
        }
      }
    }
  }
}
`;

function extractIssueKey(text: string, knownIssueKeys: Set<string>): string | undefined {
  const matches = text.match(/\b[A-Z][A-Z0-9]+-\d+\b/g);
  if (!matches) return undefined;
  for (const m of matches) {
    if (knownIssueKeys.has(m)) return m;
  }
  return matches[0];
}

export function normalizePrUrlToId(url: string): string | undefined {
  const match = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
  if (!match) return undefined;
  return `${match[1]}/${match[2]}#${match[3]}`.toLowerCase();
}

export function buildIssueByPrIdMap(issues: RawIssue[]): Map<string, RawIssue> {
  const map = new Map<string, RawIssue>();
  for (const issue of issues) {
    for (const url of issue.linkedPrUrls ?? []) {
      const prId = normalizePrUrlToId(url);
      if (!prId) continue;
      const existing = map.get(prId);
      // Prefer an active (non-completed, non-canceled) issue if multiple issues attach the same PR
      if (!existing || ((existing.completed || existing.canceled) && !issue.completed && !issue.canceled)) {
        map.set(prId, issue);
      }
    }
  }
  return map;
}

export function resolveIssueForPullRequest(
  prId: string,
  searchText: string,
  issueByKey: Map<string, RawIssue>,
  issueByPrId: Map<string, RawIssue>,
): { issueKey?: string; matchedIssue?: RawIssue } {
  const attached = issueByPrId.get(prId.toLowerCase());
  if (attached) {
    return { issueKey: attached.key, matchedIssue: attached };
  }
  const knownKeys = new Set(issueByKey.keys());
  const issueKey = extractIssueKey(searchText, knownKeys);
  const matchedIssue = issueKey ? issueByKey.get(issueKey) : undefined;
  return { issueKey: matchedIssue?.key ?? issueKey, matchedIssue };
}

function mapCiState(raw: string | undefined): RawPullRequest['ciState'] {
  switch (raw) {
    case 'SUCCESS':
      return 'SUCCESS';
    case 'FAILURE':
    case 'ERROR':
      return 'FAILURE';
    case 'PENDING':
    case 'EXPECTED':
      return 'PENDING';
    default:
      return 'UNKNOWN';
  }
}

export class GitHubCodeHostAdapter implements CodeHostAdapter {
  readonly name = 'GitHub GraphQL';
  private readonly token: string;
  private readonly repos: CanopyRepoConfig[];
  private readonly author?: string;

  constructor(opts: GitHubAdapterOptions) {
    this.token = opts.token;
    this.repos = opts.repos.map((r) => (typeof r === 'string' ? { repo: r } : r));
    this.author = opts.author?.toLowerCase();
  }

  async fetchOpenPullRequests(issues: RawIssue[]): Promise<RawPullRequest[]> {
    const issueByKey = new Map(issues.map((i) => [i.key.toUpperCase(), i]));
    const issueByPrId = buildIssueByPrIdMap(issues);
    const results: RawPullRequest[] = [];

    for (const entry of this.repos) {
      const [owner, name] = entry.repo.split('/');
      if (!owner || !name) continue;

      const res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          'user-agent': 'canopy-server',
        },
        body: JSON.stringify({ query: PR_QUERY, variables: { owner, name } }),
      });
      if (!res.ok) {
        throw new Error(`GitHub GraphQL error (${res.status}) for ${entry.repo}`);
      }
      const json = (await res.json()) as { data?: any; errors?: Array<{ message: string }> };
      if (json.errors?.length) {
        throw new Error(`GitHub GraphQL errors for ${entry.repo}: ${json.errors.map((e) => e.message).join('; ')}`);
      }

      const nodes: any[] = json.data?.repository?.pullRequests?.nodes ?? [];
      for (const n of nodes) {
        const authorLogin: string | undefined = n.author?.login;
        if (this.author && authorLogin?.toLowerCase() !== this.author) continue;

        const prId = `${entry.repo}#${n.number}`;
        const searchText = `${n.headRefName ?? ''} ${n.title ?? ''} ${n.body ?? ''}`.toUpperCase();
        const { issueKey, matchedIssue } = resolveIssueForPullRequest(
          prId,
          searchText,
          issueByKey,
          issueByPrId,
        );

        const reviews: PullRequestReview[] = (n.reviews?.nodes ?? [])
          .filter((r: any) => r?.author?.login && r?.state)
          .map((r: any) => ({
            author: r.author.login,
            state: r.state,
            submittedAt: r.submittedAt ?? n.updatedAt,
            isBot: r.author.__typename === 'Bot' ? true : undefined,
          }));

        const requestedReviewers: string[] = (n.reviewRequests?.nodes ?? [])
          .map((rr: any) => rr?.requestedReviewer?.login ?? rr?.requestedReviewer?.name)
          .filter(Boolean);

        const unresolvedThreads: number = (n.reviewThreads?.nodes ?? []).filter(
          (t: any) => t && t.isResolved === false,
        ).length;

        const rollupState: string | undefined =
          n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;

        results.push({
          id: `${entry.repo}#${n.number}`,
          repo: entry.repo,
          repoLabel: entry.label ?? name,
          number: n.number,
          title: n.title,
          url: n.url,
          author: authorLogin,
          issueKey: matchedIssue?.key ?? issueKey,
          issueUrl: matchedIssue?.url,
          umbrellaKey: matchedIssue?.umbrellaKey,
          isDraft: Boolean(n.isDraft),
          headBranch: n.headRefName ?? '',
          baseBranch: n.baseRefName ?? 'main',
          mergeable:
            n.mergeable === 'MERGEABLE' || n.mergeable === 'CONFLICTING' ? n.mergeable : 'UNKNOWN',
          ciState: mapCiState(rollupState),
          additions: Number(n.additions ?? 0),
          deletions: Number(n.deletions ?? 0),
          reviewRounds: Math.max(1, reviews.filter((r) => r.state !== 'COMMENTED').length),
          unresolvedThreads,
          requestedReviewers,
          createdAt: n.createdAt,
          updatedAt: n.updatedAt,
          reviews,
        });
      }
    }

    return results;
  }
}
