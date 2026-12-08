import type { CodeHostAdapter, PullRequestReview, RawIssue, RawPullRequest } from '@canopy/core';
import type { CanopyRepoConfig } from '../config.js';

interface GitHubAdapterOptions {
  token: string;
  repos: Array<string | CanopyRepoConfig>;
  author?: string;
}

const REPO_RULES_QUERY = `
query RepoRequiredChecks($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    branchProtectionRules(first: 10) {
      nodes {
        pattern
        requiredStatusCheckContexts
      }
    }
    rulesets(first: 20, includeParents: true) {
      nodes {
        enforcement
        rules(first: 20) {
          nodes {
            parameters {
              ... on RequiredStatusChecksParameters {
                requiredStatusChecks {
                  context
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const PR_FIELDS = `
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
          contexts(first: 50) {
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
              }
              ... on StatusContext {
                context
                state
              }
            }
          }
        }
      }
    }
  }
`;

const PR_QUERY = `
query OpenPrs($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        ${PR_FIELDS}
      }
    }
  }
}
`;

const AUTHOR_PR_SEARCH_QUERY = `
query AuthorOpenPrs($searchQuery: String!) {
  search(query: $searchQuery, type: ISSUE, first: 50) {
    nodes {
      ... on PullRequest {
        ${PR_FIELDS}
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

export interface RawCheckContext {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
}

const FAILING_CHECK_STATES = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'CANCELLED',
  'STARTUP_FAILURE',
]);

const PENDING_CHECK_STATES = new Set([
  'PENDING',
  'EXPECTED',
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'REQUESTED',
]);

const PASSING_CHECK_STATES = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

function classifyCheckContext(ctx: RawCheckContext): 'FAILURE' | 'PENDING' | 'SUCCESS' | 'UNKNOWN' {
  if (ctx.__typename === 'CheckRun' || ctx.status !== undefined) {
    const status = (ctx.status ?? '').toUpperCase();
    if (status && status !== 'COMPLETED') return 'PENDING';
    const conclusion = (ctx.conclusion ?? '').toUpperCase();
    if (FAILING_CHECK_STATES.has(conclusion)) return 'FAILURE';
    if (PASSING_CHECK_STATES.has(conclusion)) return 'SUCCESS';
    return 'UNKNOWN';
  }
  const state = (ctx.state ?? '').toUpperCase();
  if (FAILING_CHECK_STATES.has(state)) return 'FAILURE';
  if (PENDING_CHECK_STATES.has(state)) return 'PENDING';
  if (PASSING_CHECK_STATES.has(state)) return 'SUCCESS';
  return 'UNKNOWN';
}

export function extractRequiredCheckContexts(repoNode: any): Set<string> {
  const required = new Set<string>();
  for (const rule of repoNode?.branchProtectionRules?.nodes ?? []) {
    for (const ctx of rule?.requiredStatusCheckContexts ?? []) {
      if (typeof ctx === 'string' && ctx.trim()) required.add(ctx.trim().toLowerCase());
    }
  }
  for (const rs of repoNode?.rulesets?.nodes ?? []) {
    if (rs?.enforcement !== 'ACTIVE') continue;
    for (const rule of rs?.rules?.nodes ?? []) {
      for (const check of rule?.parameters?.requiredStatusChecks ?? []) {
        if (typeof check?.context === 'string' && check.context.trim()) {
          required.add(check.context.trim().toLowerCase());
        }
      }
    }
  }
  return required;
}

function isExplicitlyNonBlockingName(name: string): boolean {
  return /^\s*\[?\s*non[- ]?blocking\s*\]?/i.test(name) || /\(non[- ]?blocking\)/i.test(name);
}

function isReviewGateCheckName(name: string): boolean {
  return /\bownership\s+requirements\b/i.test(name) || /\bcodeowners?\b/i.test(name);
}

export function computeCiState(
  rollupState: string | undefined,
  contexts: RawCheckContext[],
  requiredContexts: Set<string>,
): { ciState: RawPullRequest['ciState']; nonBlockingCiFailures?: string[] } {
  if (!contexts.length) {
    return { ciState: mapCiState(rollupState) };
  }

  const hasRequiredList = requiredContexts.size > 0;
  const blocking: Array<{ name: string; state: 'FAILURE' | 'PENDING' | 'SUCCESS' | 'UNKNOWN' }> = [];
  const nonBlockingFailures: string[] = [];

  for (const ctx of contexts) {
    const rawName = (ctx.name ?? ctx.context ?? '').trim();
    if (!rawName) continue;
    // Ownership/CODEOWNERS status checks reflect review approval, not CI build/test health.
    if (isReviewGateCheckName(rawName)) continue;
    const state = classifyCheckContext(ctx);
    const isRequired = hasRequiredList
      ? requiredContexts.has(rawName.toLowerCase())
      : !isExplicitlyNonBlockingName(rawName);
    if (isRequired) {
      blocking.push({ name: rawName, state });
    } else if (state === 'FAILURE') {
      nonBlockingFailures.push(rawName);
    }
  }

  const dedupNonBlocking = Array.from(new Set(nonBlockingFailures));
  const nonBlockingCiFailures = dedupNonBlocking.length > 0 ? dedupNonBlocking : undefined;

  if (blocking.length === 0) {
    // If a repo defines required checks but none have reported yet, avoid treating non-blocking failures as blocking CI
    if (hasRequiredList) {
      return { ciState: 'PENDING', nonBlockingCiFailures };
    }
    return { ciState: mapCiState(rollupState), nonBlockingCiFailures };
  }

  if (blocking.some((b) => b.state === 'FAILURE')) {
    return { ciState: 'FAILURE', nonBlockingCiFailures };
  }
  if (blocking.some((b) => b.state === 'PENDING')) {
    return { ciState: 'PENDING', nonBlockingCiFailures };
  }
  if (blocking.some((b) => b.state === 'SUCCESS')) {
    return { ciState: 'SUCCESS', nonBlockingCiFailures };
  }
  return { ciState: 'UNKNOWN', nonBlockingCiFailures };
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

  private async graphqlRequest(
    query: string,
    variables: Record<string, unknown>,
    repoLabel: string,
  ): Promise<any> {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          'user-agent': 'canopy-server',
        },
        body: JSON.stringify({ query, variables }),
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: any; errors?: Array<{ message: string }> };
        if (json.errors?.length) {
          throw new Error(
            `GitHub GraphQL errors for ${repoLabel}: ${json.errors.map((e) => e.message).join('; ')}`,
          );
        }
        return json.data;
      }
      lastStatus = res.status;
      if (res.status !== 502 && res.status !== 503 && res.status !== 504) {
        break;
      }
    }
    throw new Error(`GitHub GraphQL error (${lastStatus}) for ${repoLabel}`);
  }

  async fetchOpenPullRequests(issues: RawIssue[]): Promise<RawPullRequest[]> {
    const issueByKey = new Map(issues.map((i) => [i.key.toUpperCase(), i]));
    const issueByPrId = buildIssueByPrIdMap(issues);
    const results: RawPullRequest[] = [];

    for (const entry of this.repos) {
      const [owner, name] = entry.repo.split('/');
      if (!owner || !name) continue;

      let requiredContexts = new Set<string>();
      try {
        const rulesData = await this.graphqlRequest(
          REPO_RULES_QUERY,
          { owner, name },
          entry.repo,
        );
        requiredContexts = extractRequiredCheckContexts(rulesData?.repository);
      } catch {
        // Fall back to name-based heuristic when branch rulesets aren't readable
      }

      let nodes: any[] = [];
      if (this.author) {
        const searchQuery = `repo:${owner}/${name} is:pr is:open author:${this.author}`;
        const data = await this.graphqlRequest(
          AUTHOR_PR_SEARCH_QUERY,
          { searchQuery },
          entry.repo,
        );
        nodes = (data?.search?.nodes ?? []).filter((n: any) => n && typeof n.number === 'number');
      } else {
        const data = await this.graphqlRequest(PR_QUERY, { owner, name }, entry.repo);
        nodes = data?.repository?.pullRequests?.nodes ?? [];
      }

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

        const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup;
        const rollupState: string | undefined = rollup?.state;
        const checkContexts: RawCheckContext[] = rollup?.contexts?.nodes ?? [];
        const { ciState, nonBlockingCiFailures } = computeCiState(
          rollupState,
          checkContexts,
          requiredContexts,
        );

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
          ciState,
          nonBlockingCiFailures,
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
