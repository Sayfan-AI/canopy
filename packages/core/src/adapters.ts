import { PortfolioSnapshot, RawIssue, RawPullRequest, RawUmbrella } from './types.js';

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

/**
 * Read-only state store interface.
 * Default implementation is in-memory; swap in Redis for multi-instance deployments.
 */
export interface StateStore {
  getSnapshot(): Promise<PortfolioSnapshot | null>;
  setSnapshot(snapshot: PortfolioSnapshot): Promise<void>;
}

export class InMemoryStateStore implements StateStore {
  private snapshot: PortfolioSnapshot | null = null;

  async getSnapshot(): Promise<PortfolioSnapshot | null> {
    return this.snapshot;
  }

  async setSnapshot(snapshot: PortfolioSnapshot): Promise<void> {
    this.snapshot = snapshot;
  }
}
