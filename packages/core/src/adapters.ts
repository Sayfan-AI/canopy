import {
  AttentionItem,
  ChainMetadata,
  PortfolioSnapshot,
  RawIssue,
  RawPullRequest,
  RawUmbrella,
  RawWorkspace,
} from './types.js';

export interface IssueTrackerAdapter {
  readonly name: string;
  fetchUmbrellasAndIssues(): Promise<{
    umbrellas: RawUmbrella[];
    issues: RawIssue[];
  }>;
}

export interface CodeHostAdapter {
  readonly name: string;
  fetchOpenPullRequests(issues: RawIssue[]): Promise<RawPullRequest[]>;
}

export interface WorkspaceAdapter {
  readonly name: string;
  fetchWorkspaces(): Promise<RawWorkspace[]>;
}

export interface ReviewThreadAdapter {
  readonly name: string;
  /** Maps lowercased PR id ("owner/repo#number") to its review thread URL. */
  fetchReviewThreadUrls(): Promise<Map<string, string>>;
}

/**
 * State store interface for live snapshots, chain annotations, and agent attention items.
 * Default implementation is in-memory; swap in Redis for multi-instance deployments.
 */
export interface StateStore {
  getSnapshot(): Promise<PortfolioSnapshot | null>;
  setSnapshot(snapshot: PortfolioSnapshot): Promise<void>;
  getChainMeta(): Promise<Record<string, ChainMetadata>>;
  setChainMeta(chainKey: string, meta: ChainMetadata | null): Promise<Record<string, ChainMetadata>>;
  getAttention(): Promise<AttentionItem[]>;
  upsertAttention(item: AttentionItem): Promise<AttentionItem[]>;
  removeAttention(id: string): Promise<AttentionItem[]>;
}

export class InMemoryStateStore implements StateStore {
  private snapshot: PortfolioSnapshot | null = null;
  private chainMeta: Record<string, ChainMetadata> = {};
  private attention: Map<string, AttentionItem> = new Map();

  async getSnapshot(): Promise<PortfolioSnapshot | null> {
    return this.snapshot;
  }

  async setSnapshot(snapshot: PortfolioSnapshot): Promise<void> {
    this.snapshot = snapshot;
  }

  async getChainMeta(): Promise<Record<string, ChainMetadata>> {
    return { ...this.chainMeta };
  }

  async setChainMeta(chainKey: string, meta: ChainMetadata | null): Promise<Record<string, ChainMetadata>> {
    if (meta === null) {
      delete this.chainMeta[chainKey];
    } else {
      this.chainMeta[chainKey] = meta;
    }
    return { ...this.chainMeta };
  }

  async getAttention(): Promise<AttentionItem[]> {
    return Array.from(this.attention.values()).sort((a, b) => a.since.localeCompare(b.since));
  }

  async upsertAttention(item: AttentionItem): Promise<AttentionItem[]> {
    this.attention.set(item.id, item);
    return this.getAttention();
  }

  async removeAttention(id: string): Promise<AttentionItem[]> {
    this.attention.delete(id);
    return this.getAttention();
  }
}
