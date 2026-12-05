import {
  buildPortfolioSnapshot,
  CodeHostAdapter,
  DEFAULT_REVIEW_POLICY,
  DemoCodeHostAdapter,
  DemoTrackerAdapter,
  InMemoryStateStore,
  IssueTrackerAdapter,
  PortfolioSnapshot,
  RawIssue,
  RawPullRequest,
  RawUmbrella,
  ReviewPolicy,
  StateStore,
} from '@canopy/core';

export type SnapshotListener = (snapshot: PortfolioSnapshot) => void;

export class PortfolioEngine {
  private readonly store: StateStore;
  private readonly tracker: IssueTrackerAdapter;
  private readonly codeHost: CodeHostAdapter;
  private readonly mode: 'live' | 'demo';
  private readonly policy: ReviewPolicy;
  private readonly listeners = new Set<SnapshotListener>();

  // Cached raw entities so webhooks can apply incremental updates without a full repoll
  private umbrellas: RawUmbrella[] = [];
  private issues: RawIssue[] = [];
  private pullRequests: RawPullRequest[] = [];

  constructor(opts?: {
    store?: StateStore;
    tracker?: IssueTrackerAdapter;
    codeHost?: CodeHostAdapter;
    mode?: 'live' | 'demo';
    policy?: ReviewPolicy;
  }) {
    this.store = opts?.store ?? new InMemoryStateStore();
    this.tracker = opts?.tracker ?? new DemoTrackerAdapter();
    this.codeHost = opts?.codeHost ?? new DemoCodeHostAdapter();
    this.mode = opts?.mode ?? 'demo';
    this.policy = opts?.policy ?? DEFAULT_REVIEW_POLICY;
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get clientCount(): number {
    return this.listeners.size;
  }

  async getSnapshot(): Promise<PortfolioSnapshot> {
    const existing = await this.store.getSnapshot();
    if (existing) return existing;
    return this.fullSync();
  }

  async fullSync(): Promise<PortfolioSnapshot> {
    const { umbrellas, issues } = await this.tracker.fetchUmbrellasAndIssues();
    const pullRequests = await this.codeHost.fetchOpenPullRequests(issues);
    this.umbrellas = umbrellas;
    this.issues = issues;
    this.pullRequests = pullRequests;
    return this.recomputeAndBroadcast();
  }

  async applyPullRequestUpsert(pr: RawPullRequest): Promise<PortfolioSnapshot> {
    const idx = this.pullRequests.findIndex((p) => p.id === pr.id);
    if (idx >= 0) this.pullRequests[idx] = pr;
    else this.pullRequests.push(pr);
    return this.recomputeAndBroadcast();
  }

  async applyPullRequestRemove(prId: string): Promise<PortfolioSnapshot> {
    this.pullRequests = this.pullRequests.filter((p) => p.id !== prId);
    return this.recomputeAndBroadcast();
  }

  async applyPullRequestReview(
    prId: string,
    review: {
      author: string;
      state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';
      submittedAt: string;
      isBot?: boolean;
    },
  ): Promise<PortfolioSnapshot | null> {
    const pr = this.pullRequests.find((p) => p.id === prId);
    if (!pr) return null;
    pr.reviews = [...pr.reviews, review];
    pr.reviewRounds += 1;
    pr.updatedAt = review.submittedAt;
    return this.recomputeAndBroadcast();
  }

  async applyIssueRelationUpdate(issueKey: string, blocksKeys: string[]): Promise<PortfolioSnapshot | null> {
    const issue = this.issues.find((i) => i.key === issueKey);
    if (!issue) return null;
    issue.blocksKeys = blocksKeys;
    return this.recomputeAndBroadcast();
  }

  private async recomputeAndBroadcast(): Promise<PortfolioSnapshot> {
    const snapshot = buildPortfolioSnapshot({
      umbrellas: this.umbrellas,
      issues: this.issues,
      pullRequests: this.pullRequests,
      mode: this.mode,
      sources: [this.tracker.name, this.codeHost.name],
      policy: this.policy,
    });
    await this.store.setSnapshot(snapshot);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
    return snapshot;
  }
}
