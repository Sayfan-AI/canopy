import {
  AttentionItem,
  buildPortfolioSnapshot,
  CanopyTransitionEvent,
  ChainMetadata,
  CodeHostAdapter,
  DEFAULT_REVIEW_POLICY,
  DemoCodeHostAdapter,
  DemoTrackerAdapter,
  diffSnapshots,
  getDemoAttentionItems,
  getDemoChainMeta,
  InMemoryStateStore,
  IssueTrackerAdapter,
  PortfolioSnapshot,
  RawIssue,
  RawPullRequest,
  RawUmbrella,
  RawWorkspace,
  ReviewPolicy,
  ReviewThreadAdapter,
  StateStore,
  WorkspaceAdapter,
} from '@canopy/core';
import {
  OutboundWebhookConfig,
  OutboundWebhookDispatcher,
  RegisteredWebhook,
} from './outbound.js';

export type SnapshotListener = (snapshot: PortfolioSnapshot) => void;
export type TransitionListener = (events: CanopyTransitionEvent[]) => void;

export class PortfolioEngine {
  private readonly store: StateStore;
  private tracker: IssueTrackerAdapter;
  private codeHost: CodeHostAdapter;
  private readonly workspaceProvider?: WorkspaceAdapter;
  private reviewThreadProvider?: ReviewThreadAdapter;
  private readonly mode: 'live' | 'demo';
  private policy: ReviewPolicy;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly transitionListeners = new Set<TransitionListener>();
  private readonly webhooks: OutboundWebhookDispatcher;
  private recentEvents: CanopyTransitionEvent[] = [];

  // Cached raw entities so webhooks can apply incremental updates without a full repoll
  private umbrellas: RawUmbrella[] = [];
  private issues: RawIssue[] = [];
  private pullRequests: RawPullRequest[] = [];
  private workspaces: RawWorkspace[] = [];

  constructor(opts?: {
    store?: StateStore;
    tracker?: IssueTrackerAdapter;
    codeHost?: CodeHostAdapter;
    workspaceProvider?: WorkspaceAdapter;
    reviewThreadProvider?: ReviewThreadAdapter;
    mode?: 'live' | 'demo';
    policy?: ReviewPolicy;
    outboundWebhooks?: OutboundWebhookConfig[];
    webhookDispatcher?: OutboundWebhookDispatcher;
  }) {
    this.store = opts?.store ?? new InMemoryStateStore();
    this.tracker = opts?.tracker ?? new DemoTrackerAdapter();
    this.codeHost = opts?.codeHost ?? new DemoCodeHostAdapter();
    this.workspaceProvider = opts?.workspaceProvider;
    this.reviewThreadProvider = opts?.reviewThreadProvider;
    this.mode = opts?.mode ?? 'demo';
    this.policy = opts?.policy ?? DEFAULT_REVIEW_POLICY;
    this.webhooks = opts?.webhookDispatcher ?? new OutboundWebhookDispatcher(opts?.outboundWebhooks ?? []);
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeTransitions(listener: TransitionListener): () => void {
    this.transitionListeners.add(listener);
    return () => {
      this.transitionListeners.delete(listener);
    };
  }

  getRecentEvents(): CanopyTransitionEvent[] {
    return this.recentEvents.slice();
  }

  listOutboundWebhooks(): RegisteredWebhook[] {
    return this.webhooks.list();
  }

  registerOutboundWebhook(cfg: OutboundWebhookConfig): RegisteredWebhook {
    return this.webhooks.register(cfg);
  }

  removeOutboundWebhook(id: string): boolean {
    return this.webhooks.remove(id);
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
    if (this.mode === 'demo') {
      const existingMeta = await this.store.getChainMeta();
      if (Object.keys(existingMeta).length === 0) {
        for (const [key, meta] of Object.entries(getDemoChainMeta())) {
          await this.store.setChainMeta(key, meta);
        }
      }
      const existingAttention = await this.store.getAttention();
      if (existingAttention.length === 0) {
        for (const item of getDemoAttentionItems()) {
          await this.store.upsertAttention(item);
        }
      }
    }
    const { umbrellas, issues } = await this.tracker.fetchUmbrellasAndIssues();
    const [pullRequests, workspaces, reviewThreads] = await Promise.all([
      this.codeHost.fetchOpenPullRequests(issues),
      this.workspaceProvider ? this.workspaceProvider.fetchWorkspaces() : Promise.resolve([]),
      this.reviewThreadProvider
        ? this.reviewThreadProvider.fetchReviewThreadUrls()
        : Promise.resolve(new Map<string, string>()),
    ]);
    this.umbrellas = umbrellas;
    this.issues = issues;
    this.pullRequests = pullRequests.map((pr) => {
      const reviewThreadUrl = pr.reviewThreadUrl ?? reviewThreads.get(pr.id.toLowerCase());
      return reviewThreadUrl ? { ...pr, reviewThreadUrl } : pr;
    });
    this.workspaces = workspaces;
    return this.recomputeAndBroadcast();
  }

  async reconfigure(opts: {
    tracker?: IssueTrackerAdapter;
    codeHost?: CodeHostAdapter;
    reviewThreadProvider?: ReviewThreadAdapter;
    policy?: ReviewPolicy;
  }): Promise<PortfolioSnapshot> {
    if (opts.tracker) this.tracker = opts.tracker;
    if (opts.codeHost) this.codeHost = opts.codeHost;
    if (opts.reviewThreadProvider !== undefined) this.reviewThreadProvider = opts.reviewThreadProvider;
    if (opts.policy) this.policy = opts.policy;
    return this.fullSync();
  }

  async getChainMeta(): Promise<Record<string, ChainMetadata>> {
    return this.store.getChainMeta();
  }

  async setChainMeta(chainKey: string, meta: ChainMetadata | null): Promise<PortfolioSnapshot> {
    await this.store.setChainMeta(chainKey, meta);
    return this.recomputeAndBroadcast();
  }

  async getAttention(): Promise<AttentionItem[]> {
    return this.store.getAttention();
  }

  async upsertAttention(item: AttentionItem): Promise<PortfolioSnapshot> {
    await this.store.upsertAttention(item);
    return this.recomputeAndBroadcast();
  }

  async removeAttention(id: string): Promise<PortfolioSnapshot> {
    await this.store.removeAttention(id);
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
    const [prevSnapshot, chainMeta, attention] = await Promise.all([
      this.store.getSnapshot(),
      this.store.getChainMeta(),
      this.store.getAttention(),
    ]);
    const sources = [this.tracker.name, this.codeHost.name];
    if (this.workspaceProvider && this.workspaces.length > 0) {
      sources.push(this.workspaceProvider.name);
    }
    const snapshot = buildPortfolioSnapshot({
      umbrellas: this.umbrellas,
      issues: this.issues,
      pullRequests: this.pullRequests,
      workspaces: this.workspaces,
      mode: this.mode,
      sources,
      policy: this.policy,
      chainMeta,
      attention,
    });
    await this.store.setSnapshot(snapshot);
    for (const listener of this.listeners) {
      listener(snapshot);
    }

    const transitions = diffSnapshots(prevSnapshot, snapshot);
    if (transitions.length > 0) {
      this.recentEvents = [...transitions, ...this.recentEvents].slice(0, 50);
      for (const listener of this.transitionListeners) {
        listener(transitions);
      }
      await this.webhooks.dispatch(transitions);
    }

    return snapshot;
  }
}
