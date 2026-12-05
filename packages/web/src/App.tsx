import React, { useEffect, useMemo, useState } from 'react';
import type { DependencyChain, PortfolioSnapshot, PullRequestNode, UmbrellaNode } from '@canopy/core';

type ReviewFilterId =
  | 'changes_requested'
  | 'changes_requested_human'
  | 'changes_requested_bot'
  | 'approved'
  | 'approved_human'
  | 'approved_bot'
  | 'waiting_review'
  | 'draft';

type DependencyFilterId = 'blocking_downstream' | 'blocked_by_pr';

type HealthFilterId = 'not_converging' | 'ci_failing';

type FilterId = ReviewFilterId | DependencyFilterId | HealthFilterId;

type FilterGroupId = 'review' | 'dependencies' | 'health';

const FILTER_GROUPS: Array<{
  id: FilterGroupId;
  title: string;
  options: Array<{ id: FilterId; label: string }>;
}> = [
  {
    id: 'review',
    title: 'Review',
    options: [
      { id: 'changes_requested', label: 'Changes requested (any)' },
      { id: 'changes_requested_human', label: 'Changes requested (human)' },
      { id: 'changes_requested_bot', label: 'Changes requested (bot)' },
      { id: 'approved', label: 'Approved (any)' },
      { id: 'approved_human', label: 'Approved (human)' },
      { id: 'approved_bot', label: 'Approved (bot)' },
      { id: 'waiting_review', label: 'Waiting for review' },
      { id: 'draft', label: 'Draft' },
    ],
  },
  {
    id: 'dependencies',
    title: 'Dependencies',
    options: [
      { id: 'blocking_downstream', label: 'Blocking downstream PRs' },
      { id: 'blocked_by_pr', label: 'Blocked by upstream PR' },
    ],
  },
  {
    id: 'health',
    title: 'Health',
    options: [
      { id: 'not_converging', label: 'Not converging (NC)' },
      { id: 'ci_failing', label: 'CI failing (F)' },
    ],
  },
];

type Selection =
  | { kind: 'umbrella'; umbrellaKey: string }
  | { kind: 'chain'; umbrellaKey: string; chainId: string }
  | { kind: 'pr'; umbrellaKey: string; prId: string };

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`chevron ${open ? 'open' : ''}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4.25 2.5L7.75 6L4.25 9.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function matchesSingleFilter(pr: PullRequestNode, filter: FilterId): boolean {
  switch (filter) {
    case 'changes_requested':
      return pr.reviewStatus.hasChangesRequested;
    case 'changes_requested_human':
      return pr.reviewStatus.changesRequestedByHuman;
    case 'changes_requested_bot':
      return pr.reviewStatus.changesRequestedByBot;
    case 'approved':
      return pr.reviewStatus.isApproved;
    case 'approved_human':
      return pr.reviewStatus.approvedByHuman;
    case 'approved_bot':
      return pr.reviewStatus.approvedByBot;
    case 'waiting_review':
      return pr.reviewStatus.primary === 'waiting_review';
    case 'draft':
      return pr.reviewStatus.primary === 'draft';
    case 'blocking_downstream':
      return pr.isBlockingDownstream;
    case 'blocked_by_pr':
      return pr.isBlockedByPr;
    case 'not_converging':
      return !pr.convergence.converging;
    case 'ci_failing':
      return pr.ciState === 'FAILURE';
  }
}

/**
 * Within each filter group, checked items combine with OR.
 * Across groups (Review AND Dependencies AND Health), active groups combine with AND.
 */
function matchesActiveFilters(pr: PullRequestNode, activeFilters: Set<FilterId>): boolean {
  if (activeFilters.size === 0) return true;
  for (const group of FILTER_GROUPS) {
    const selectedInGroup = group.options.filter((opt) => activeFilters.has(opt.id));
    if (selectedInGroup.length === 0) continue;
    const matchedGroup = selectedInGroup.some((opt) => matchesSingleFilter(pr, opt.id));
    if (!matchedGroup) return false;
  }
  return true;
}

function reviewBadgeLabel(primary: PullRequestNode['reviewStatus']['primary']): string {
  switch (primary) {
    case 'changes_requested_human':
      return 'Changes requested (human)';
    case 'changes_requested_bot':
      return 'Changes requested (bot)';
    case 'approved_human':
      return 'Approved (human)';
    case 'approved_bot':
      return 'Approved (bot)';
    case 'waiting_review':
      return 'Waiting review';
    case 'draft':
      return 'Draft';
  }
}

function statusDotColor(pr: PullRequestNode): string {
  if (pr.reviewStatus.hasChangesRequested) return '#d9483b';
  if (pr.reviewStatus.approvedByHuman) return '#1b707b';
  if (pr.reviewStatus.approvedByBot) return '#2f9e66';
  if (pr.reviewStatus.primary === 'waiting_review') return '#d9822b';
  return '#848378';
}

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  const [snapshot, setSnapshot] = useState<PortfolioSnapshot | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [hideInactive, setHideInactive] = useState(true);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [activeFilters, setActiveFilters] = useState<Set<FilterId>>(() => new Set());
  const [expandedUmbrellas, setExpandedUmbrellas] = useState<Record<string, boolean>>({});
  const [expandedChains, setExpandedChains] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    let active = true;
    fetch('/api/snapshot')
      .then((r) => r.json())
      .then((data: PortfolioSnapshot) => {
        if (!active) return;
        setSnapshot(data);
        const initUmb: Record<string, boolean> = {};
        const initChain: Record<string, boolean> = {};
        for (const u of data.umbrellas) {
          initUmb[u.key] = u.status === 'active';
          for (const c of u.chains) initChain[c.id] = true;
        }
        setExpandedUmbrellas(initUmb);
        setExpandedChains(initChain);
        if (data.umbrellas[0]) {
          setSelection({ kind: 'umbrella', umbrellaKey: data.umbrellas[0].key });
        }
      })
      .catch(() => {});

    const es = new EventSource('/api/events');
    es.addEventListener('open', () => setSseConnected(true));
    es.addEventListener('error', () => setSseConnected(false));
    es.addEventListener('snapshot', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as PortfolioSnapshot;
        setSnapshot(next);
        setSseConnected(true);
      } catch {
        // ignore malformed event
      }
    });

    return () => {
      active = false;
      es.close();
    };
  }, []);

  const visibleUmbrellas = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.umbrellas.filter((u) => {
      if (hideInactive && (u.status !== 'active' || u.counts.openPrs === 0)) return false;
      return true;
    });
  }, [snapshot, hideInactive]);

  function toggleFilter(id: FilterId) {
    setActiveFilters((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleRefresh() {
    const res = await fetch('/api/refresh', { method: 'POST' });
    if (res.ok) setSnapshot(await res.json());
  }

  function selectItem(next: Selection) {
    setSelection(next);
    setActiveTab(next.kind === 'umbrella' ? 'overview' : 'primary');
    setMobileSidebarOpen(false);
  }

  const selectedUmbrella: UmbrellaNode | undefined = useMemo(() => {
    if (!snapshot || !selection) return visibleUmbrellas[0];
    return snapshot.umbrellas.find((u) => u.key === selection.umbrellaKey) ?? visibleUmbrellas[0];
  }, [snapshot, selection, visibleUmbrellas]);

  const selectedChain: DependencyChain | undefined =
    selection?.kind === 'chain' && selectedUmbrella
      ? selectedUmbrella.chains.find((c) => c.id === selection.chainId)
      : undefined;

  const selectedPr: PullRequestNode | undefined =
    selection?.kind === 'pr' && selectedUmbrella ? selectedUmbrella.prs[selection.prId] : undefined;

  return (
    <div className="canopy-app">
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="btn mobile-menu-btn"
            onClick={() => setMobileSidebarOpen((v) => !v)}
            aria-label="Toggle sidebar"
          >
            Tree
          </button>
          <div className="brand">
            <span className="brand-mark" />
            <span>Canopy</span>
          </div>
          {snapshot && <span className="mode-pill">{snapshot.mode}</span>}
        </div>
        <div className="topbar-right">
          <span className="live-status" title={snapshot ? `Updated ${snapshot.generatedAt}` : ''}>
            <span className={`live-dot ${sseConnected ? '' : 'disconnected'}`} />
            <span className="live-status-text">{sseConnected ? 'Live · SSE' : 'Connecting'}</span>
          </span>
          <button type="button" className="btn" onClick={handleRefresh}>
            Refresh
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            aria-label="Toggle theme"
          >
            {theme === 'light' ? 'Dark' : 'Light'}
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside className={`sidebar ${mobileSidebarOpen ? 'mobile-open' : ''}`}>
          <div className="sidebar-controls">
            <div className="control-row">
              <button
                type="button"
                className={`btn filter-drawer-btn ${filtersOpen || activeFilters.size > 0 ? 'active' : ''}`}
                onClick={() => setFiltersOpen((v) => !v)}
                aria-expanded={filtersOpen}
              >
                <Chevron open={filtersOpen} />
                <span>Filters{activeFilters.size > 0 ? ` (${activeFilters.size})` : ''}</span>
              </button>
              {activeFilters.size > 0 && (
                <button type="button" className="link-btn" onClick={() => setActiveFilters(new Set())}>
                  Clear
                </button>
              )}
            </div>

            {filtersOpen && (
              <div className="filter-drawer" role="group" aria-label="Filter PRs">
                <div className="drawer-group">
                  <div className="drawer-group-title">Umbrellas</div>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={hideInactive}
                      onChange={(e) => setHideInactive(e.target.checked)}
                    />
                    <span>Hide inactive umbrellas</span>
                  </label>
                </div>
                {FILTER_GROUPS.map((group) => (
                  <React.Fragment key={group.id}>
                    <div className="drawer-divider" />
                    <div className="drawer-group">
                      <div className="drawer-group-title">{group.title}</div>
                      {group.options.map((opt) => (
                        <label key={opt.id} className="checkbox-row">
                          <input
                            type="checkbox"
                            checked={activeFilters.has(opt.id)}
                            onChange={() => toggleFilter(opt.id)}
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </React.Fragment>
                ))}
              </div>
            )}
          </div>

          <nav className="sidebar-tree" aria-label="Umbrella hierarchy">
            {visibleUmbrellas.map((u) => {
              const isUmbExp = expandedUmbrellas[u.key] ?? true;
              const isUmbSel = selection?.kind === 'umbrella' && selection.umbrellaKey === u.key;
              const filteredPrCount = Object.values(u.prs).filter((p) =>
                matchesActiveFilters(p, activeFilters),
              ).length;

              return (
                <div key={u.key} className="tree-umbrella">
                  <div className={`tree-row ${isUmbSel ? 'selected' : ''}`}>
                    <button
                      type="button"
                      className="chevron-btn"
                      aria-label={isUmbExp ? `Collapse ${u.shortName}` : `Expand ${u.shortName}`}
                      aria-expanded={isUmbExp}
                      onClick={() => setExpandedUmbrellas((prev) => ({ ...prev, [u.key]: !isUmbExp }))}
                    >
                      <Chevron open={isUmbExp} />
                    </button>
                    <button
                      type="button"
                      className="tree-select-btn"
                      onClick={() => selectItem({ kind: 'umbrella', umbrellaKey: u.key })}
                    >
                      <span className="dot" style={{ background: u.color }} />
                      <span className="tree-label">{u.shortName}</span>
                    </button>
                    <a
                      className="tree-issue-link mono"
                      href={u.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={`Open ${u.key}`}
                    >
                      {u.key}
                    </a>
                    <span className="tree-count num">{filteredPrCount}</span>
                  </div>

                  {isUmbExp && (
                    <div>
                      {u.chains.map((chain) => {
                        const visibleNodes = chain.nodes.filter((n) =>
                          matchesActiveFilters(u.prs[n.prId], activeFilters),
                        );
                        if (!visibleNodes.length) return null;
                        const isChainExp = expandedChains[chain.id] ?? true;
                        const isChainSel = selection?.kind === 'chain' && selection.chainId === chain.id;

                        return (
                          <div key={chain.id}>
                            <div className={`tree-row chain-row ${isChainSel ? 'selected' : ''}`}>
                              <button
                                type="button"
                                className="chevron-btn"
                                aria-label={isChainExp ? `Collapse ${chain.label}` : `Expand ${chain.label}`}
                                aria-expanded={isChainExp}
                                onClick={() =>
                                  setExpandedChains((prev) => ({ ...prev, [chain.id]: !isChainExp }))
                                }
                              >
                                <Chevron open={isChainExp} />
                              </button>
                              <button
                                type="button"
                                className="tree-select-btn"
                                onClick={() => selectItem({ kind: 'chain', umbrellaKey: u.key, chainId: chain.id })}
                              >
                                <span className="tree-label">{chain.label}</span>
                              </button>
                            </div>

                            {isChainExp &&
                              visibleNodes.map((n) => {
                                const pr = u.prs[n.prId];
                                const isPrSel = selection?.kind === 'pr' && selection.prId === pr.id;
                                return (
                                  <div key={pr.id} className={`tree-row pr-row ${isPrSel ? 'selected' : ''}`}>
                                    <button
                                      type="button"
                                      className="tree-select-btn"
                                      onClick={() => selectItem({ kind: 'pr', umbrellaKey: u.key, prId: pr.id })}
                                    >
                                      <span className="dot" style={{ background: statusDotColor(pr) }} />
                                      <span className="tree-label mono">{pr.label}</span>
                                    </button>
                                    {pr.issueKey && (
                                      <a
                                        className="tree-issue-link mono"
                                        href={pr.issueUrl ?? pr.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title={`Open ${pr.issueKey}`}
                                      >
                                        {pr.issueKey}
                                      </a>
                                    )}
                                    <span className="tree-markers">
                                      {pr.isBlockingDownstream && (
                                        <span className="badge badge-marker-b" title="Blocking downstream PRs">
                                          B
                                        </span>
                                      )}
                                      {pr.ciState === 'FAILURE' && (
                                        <span className="badge badge-marker-f" title="CI failing">
                                          F
                                        </span>
                                      )}
                                      {!pr.convergence.converging && (
                                        <span className="badge badge-marker-nc" title="Not converging">
                                          NC
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                );
                              })}
                          </div>
                        );
                      })}

                      {u.standalonePrIds
                        .map((id) => u.prs[id])
                        .filter((pr) => pr && matchesActiveFilters(pr, activeFilters))
                        .map((pr) => {
                          const isPrSel = selection?.kind === 'pr' && selection.prId === pr.id;
                          return (
                            <div key={pr.id} className={`tree-row pr-row ${isPrSel ? 'selected' : ''}`}>
                              <button
                                type="button"
                                className="tree-select-btn"
                                onClick={() => selectItem({ kind: 'pr', umbrellaKey: u.key, prId: pr.id })}
                              >
                                <span className="dot" style={{ background: statusDotColor(pr) }} />
                                <span className="tree-label mono">{pr.label}</span>
                              </button>
                              {pr.issueKey && (
                                <a
                                  className="tree-issue-link mono"
                                  href={pr.issueUrl ?? pr.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={`Open ${pr.issueKey}`}
                                >
                                  {pr.issueKey}
                                </a>
                              )}
                              <span className="tree-markers">
                                {pr.isBlockingDownstream && (
                                  <span className="badge badge-marker-b" title="Blocking downstream PRs">
                                    B
                                  </span>
                                )}
                                {pr.ciState === 'FAILURE' && (
                                  <span className="badge badge-marker-f" title="CI failing">
                                    F
                                  </span>
                                )}
                                {!pr.convergence.converging && (
                                  <span className="badge badge-marker-nc" title="Not converging">
                                    NC
                                  </span>
                                )}
                              </span>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              );
            })}
            {!visibleUmbrellas.length && <div className="empty-state">No umbrellas visible.</div>}
          </nav>

          <div className="sidebar-legend" aria-label="Marker legend">
            <span className="legend-item">
              <span className="badge badge-marker-b">B</span>
              <span>Blocking PRs</span>
            </span>
            <span className="legend-item">
              <span className="badge badge-marker-f">F</span>
              <span>CI failing</span>
            </span>
            <span className="legend-item">
              <span className="badge badge-marker-nc">NC</span>
              <span>Not converging</span>
            </span>
          </div>
        </aside>

        <main className="detail-pane">
          {!snapshot && <div className="empty-state">Loading portfolio graph...</div>}

          {snapshot && selectedUmbrella && selection?.kind === 'umbrella' && (
            <UmbrellaDetail
              umbrella={selectedUmbrella}
              activeFilters={activeFilters}
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onSelectPr={(prId) => selectItem({ kind: 'pr', umbrellaKey: selectedUmbrella.key, prId })}
              onSelectChain={(chainId) => selectItem({ kind: 'chain', umbrellaKey: selectedUmbrella.key, chainId })}
            />
          )}

          {snapshot && selectedUmbrella && selectedChain && selection?.kind === 'chain' && (
            <ChainDetail
              umbrella={selectedUmbrella}
              chain={selectedChain}
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onSelectPr={(prId) => selectItem({ kind: 'pr', umbrellaKey: selectedUmbrella.key, prId })}
            />
          )}

          {snapshot && selectedUmbrella && selectedPr && selection?.kind === 'pr' && (
            <PrDetail
              umbrella={selectedUmbrella}
              pr={selectedPr}
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onSelectPr={(prId) => selectItem({ kind: 'pr', umbrellaKey: selectedUmbrella.key, prId })}
            />
          )}
        </main>
      </div>
    </div>
  );
}

function PrCard({ pr, onClick }: { pr: PullRequestNode; onClick: () => void }) {
  const downstreamCount = Math.max(pr.blocksPrIds.length, pr.blocksIssueKeys.length);
  return (
    <div
      className={`pr-item ${pr.isBlockingDownstream ? 'is-blocker' : ''}`}
      onClick={onClick}
      role="button"
      tabIndex={0}
    >
      <div className="pr-item-top">
        <a
          className="mono"
          style={{ fontWeight: 600 }}
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          {pr.label} ↗
        </a>
        {pr.issueKey && (
          <a
            className="badge badge-neutral mono"
            href={pr.issueUrl ?? pr.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            {pr.issueKey} ↗
          </a>
        )}
        <span className={`badge badge-${pr.reviewStatus.primary}`}>
          {reviewBadgeLabel(pr.reviewStatus.primary)}
        </span>
        {pr.isBlockingDownstream && (
          <span className="badge badge-blocking-downstream">
            Blocking {downstreamCount} {downstreamCount === 1 ? 'PR' : 'PRs'}
          </span>
        )}
        {pr.isBlockedByPr && (
          <span className="badge badge-blocked-pr">
            Blocked by {pr.blockedByPrIds.length} {pr.blockedByPrIds.length === 1 ? 'PR' : 'PRs'}
          </span>
        )}
        {!pr.convergence.converging && <span className="badge badge-warn">Not converging</span>}
        <span className="mono num" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>
          {pr.loc.toLocaleString('en-US')} LOC
        </span>
      </div>
      <div className="pr-item-title">{pr.title}</div>
      <div className="pr-item-meta">
        {pr.reviewStatus.humanApprovers.length > 0 && (
          <span>Human approved: {pr.reviewStatus.humanApprovers.join(', ')}</span>
        )}
        {pr.reviewStatus.botRequesters.length > 0 && (
          <span>Bot changes requested: {pr.reviewStatus.botRequesters.join(', ')}</span>
        )}
        {pr.reviewStatus.humanRequesters.length > 0 && (
          <span>Human changes requested: {pr.reviewStatus.humanRequesters.join(', ')}</span>
        )}
        {!pr.convergence.converging && <span>Flags: {pr.convergence.reasons.join(' · ')}</span>}
      </div>
    </div>
  );
}

function UmbrellaDetail({
  umbrella,
  activeFilters,
  activeTab,
  setActiveTab,
  onSelectPr,
  onSelectChain,
}: {
  umbrella: UmbrellaNode;
  activeFilters: Set<FilterId>;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onSelectPr: (id: string) => void;
  onSelectChain: (id: string) => void;
}) {
  const pct = umbrella.counts.totalPrs
    ? Math.round((umbrella.counts.mergedPrs / umbrella.counts.totalPrs) * 100)
    : 0;
  const openPrs = Object.values(umbrella.prs).filter((p) => matchesActiveFilters(p, activeFilters));

  return (
    <div>
      <section className="detail-header">
        <div className="detail-title-row">
          <span className="dot" style={{ background: umbrella.color }} />
          <h1>{umbrella.title}</h1>
          <a className="badge badge-neutral mono" href={umbrella.url} target="_blank" rel="noopener noreferrer">
            {umbrella.key} ↗
          </a>
        </div>
        <p className="detail-desc">{umbrella.description}</p>
        <div className="progress-strip num">
          <span>
            Merged: <strong>{umbrella.counts.mergedPrs}</strong> / {umbrella.counts.totalPrs} ({pct}%)
          </span>
          <div className="progress-bar-bg">
            <div className="progress-bar-fill" style={{ width: `${pct}%` }} />
          </div>
          <span>Open: <strong>{umbrella.counts.openPrs}</strong></span>
          <span>Changes req: <strong>{umbrella.counts.changesRequested}</strong></span>
          <span>Approved: <strong>{umbrella.counts.approved}</strong></span>
          <span>Waiting: <strong>{umbrella.counts.waitingReview}</strong></span>
          <span>Blocking PRs: <strong>{umbrella.counts.blockingDownstream}</strong></span>
        </div>
      </section>

      <div className="tab-bar" role="tablist">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          Overview
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'chains' ? 'active' : ''}`}
          onClick={() => setActiveTab('chains')}
        >
          Chains ({umbrella.chains.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'open_prs' ? 'active' : ''}`}
          onClick={() => setActiveTab('open_prs')}
        >
          All Open PRs ({openPrs.length})
        </button>
      </div>

      {activeTab === 'overview' && (
        <div className="section-list">
          <div className="card">
            <div className="kv-grid num">
              <div className="kv-box">
                <div className="kv-label">Approved (Human)</div>
                <div className="kv-value">{umbrella.counts.approvedHuman}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Approved (Bot Only)</div>
                <div className="kv-value">{umbrella.counts.approvedBot}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Changes Req (Human)</div>
                <div className="kv-value">{umbrella.counts.changesRequestedHuman}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Changes Req (Bot)</div>
                <div className="kv-value">{umbrella.counts.changesRequestedBot}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Blocking Downstream</div>
                <div className="kv-value">{umbrella.counts.blockingDownstream}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Blocked by PR</div>
                <div className="kv-value">{umbrella.counts.blockedByPr}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Not Converging</div>
                <div className="kv-value">{umbrella.counts.notConverging}</div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-title">
              <span>Active Chains</span>
              <button type="button" className="btn" onClick={() => setActiveTab('chains')}>
                View all chains
              </button>
            </div>
            <div className="chain-steps">
              {umbrella.chains.map((chain) => {
                const root = umbrella.prs[chain.rootBlockerId];
                return (
                  <div
                    key={chain.id}
                    className="pr-item"
                    onClick={() => onSelectChain(chain.id)}
                    role="button"
                    tabIndex={0}
                  >
                    <div className="pr-item-top">
                      <strong>{chain.label}</strong>
                      {root && (
                        <span className={`badge badge-${root.reviewStatus.primary}`}>
                          Root: {reviewBadgeLabel(root.reviewStatus.primary)}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
              {umbrella.chains.length === 0 && <div className="empty-state">No multi-PR chains in this umbrella.</div>}
            </div>
          </div>
        </div>
      )}

      {activeTab === 'chains' && (
        <div className="section-list">
          {umbrella.chains.map((chain) => {
            const matching = chain.nodes.filter((n) => matchesActiveFilters(umbrella.prs[n.prId], activeFilters));
            if (!matching.length) return null;
            return (
              <div key={chain.id} className="card">
                <div className="card-title">
                  <span>{chain.label}</span>
                  <button type="button" className="btn" onClick={() => onSelectChain(chain.id)}>
                    Inspect chain
                  </button>
                </div>
                <div className="chain-steps">
                  {matching.map((n, idx) => (
                    <React.Fragment key={n.prId}>
                      {idx > 0 && <div className="step-arrow">↓ waits on previous PR to merge</div>}
                      <PrCard pr={umbrella.prs[n.prId]} onClick={() => onSelectPr(n.prId)} />
                    </React.Fragment>
                  ))}
                </div>
              </div>
            );
          })}

          {umbrella.standalonePrIds.filter((id) => matchesActiveFilters(umbrella.prs[id], activeFilters)).length > 0 && (
            <div className="card">
              <div className="card-title">
                <span>Standalone Open PRs</span>
              </div>
              <div className="chain-steps">
                {umbrella.standalonePrIds
                  .map((id) => umbrella.prs[id])
                  .filter((pr) => pr && matchesActiveFilters(pr, activeFilters))
                  .map((pr) => (
                    <PrCard key={pr.id} pr={pr} onClick={() => onSelectPr(pr.id)} />
                  ))}
              </div>
            </div>
          )}

          {openPrs.length === 0 && (
            <div className="card">
              <div className="empty-state">No open PRs match the active filters.</div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'open_prs' && (
        <div className="card">
          <div className="chain-steps">
            {openPrs.length ? (
              openPrs.map((pr) => <PrCard key={pr.id} pr={pr} onClick={() => onSelectPr(pr.id)} />)
            ) : (
              <div className="empty-state">No open PRs match the active filters.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ChainDetail({
  umbrella,
  chain,
  activeTab,
  setActiveTab,
  onSelectPr,
}: {
  umbrella: UmbrellaNode;
  chain: DependencyChain;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onSelectPr: (id: string) => void;
}) {
  const prs = chain.nodes.map((n) => umbrella.prs[n.prId]).filter(Boolean);
  return (
    <div>
      <section className="detail-header">
        <div className="detail-title-row">
          <h1>{chain.label}</h1>
          <a className="badge badge-neutral mono" href={umbrella.url} target="_blank" rel="noopener noreferrer">
            {umbrella.key} ↗
          </a>
        </div>
        <p className="detail-desc">
          Ordered merge pipeline from root blocker to tail. Each PR waits on the previous PR in the chain.
        </p>
      </section>

      <div className="tab-bar">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'primary' ? 'active' : ''}`}
          onClick={() => setActiveTab('primary')}
        >
          Merge Order ({prs.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'health' ? 'active' : ''}`}
          onClick={() => setActiveTab('health')}
        >
          Convergence Health
        </button>
      </div>

      {activeTab === 'primary' && (
        <div className="card">
          <div className="chain-steps">
            {prs.map((pr, idx) => (
              <React.Fragment key={pr.id}>
                {idx > 0 && <div className="step-arrow">↓ step {idx + 1} (blocked until step {idx} merges)</div>}
                <PrCard pr={pr} onClick={() => onSelectPr(pr.id)} />
              </React.Fragment>
            ))}
          </div>
        </div>
      )}

      {activeTab === 'health' && (
        <div className="card">
          <div className="kv-grid num">
            <div className="kv-box">
              <div className="kv-label">Changes Requested</div>
              <div className="kv-value">{prs.filter((p) => p.reviewStatus.hasChangesRequested).length}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Approved PRs</div>
              <div className="kv-value">{prs.filter((p) => p.reviewStatus.isApproved).length}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Not Converging</div>
              <div className="kv-value">{prs.filter((p) => !p.convergence.converging).length}</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function PrDetail({
  umbrella,
  pr,
  activeTab,
  setActiveTab,
  onSelectPr,
}: {
  umbrella: UmbrellaNode;
  pr: PullRequestNode;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onSelectPr: (id: string) => void;
}) {
  return (
    <div>
      <section className="detail-header">
        <div className="detail-title-row">
          <h1>{pr.title}</h1>
        </div>
        <div className="pr-item-top" style={{ marginTop: 8 }}>
          <a className="mono" style={{ fontWeight: 600 }} href={pr.url} target="_blank" rel="noopener noreferrer">
            {pr.label} ↗
          </a>
          {pr.issueKey && (
            <a className="badge badge-neutral mono" href={pr.issueUrl ?? pr.url} target="_blank" rel="noopener noreferrer">
              {pr.issueKey} ↗
            </a>
          )}
          <span className={`badge badge-${pr.reviewStatus.primary}`}>
            {reviewBadgeLabel(pr.reviewStatus.primary)}
          </span>
          {pr.isBlockingDownstream && (
            <span className="badge badge-blocking-downstream">
              Blocking {Math.max(pr.blocksPrIds.length, pr.blocksIssueKeys.length)} PRs
            </span>
          )}
          {pr.isBlockedByPr && (
            <span className="badge badge-blocked-pr">
              Blocked by {pr.blockedByPrIds.length} {pr.blockedByPrIds.length === 1 ? 'PR' : 'PRs'}
            </span>
          )}
          {!pr.convergence.converging && <span className="badge badge-warn">Not converging</span>}
        </div>
      </section>

      <div className="tab-bar">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'primary' ? 'active' : ''}`}
          onClick={() => setActiveTab('primary')}
        >
          Review &amp; Convergence
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'deps' ? 'active' : ''}`}
          onClick={() => setActiveTab('deps')}
        >
          Dependencies ({pr.blockedByPrIds.length + pr.blocksPrIds.length})
        </button>
      </div>

      {activeTab === 'primary' && (
        <div className="section-list">
          <div className="card">
            <div className="kv-grid num">
              <div className="kv-box">
                <div className="kv-label">Diff Size</div>
                <div className="kv-value">{pr.loc.toLocaleString('en-US')} LOC</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Review Rounds</div>
                <div className="kv-value">{pr.reviewRounds}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">Mergeable</div>
                <div className="kv-value">{pr.mergeable}</div>
              </div>
              <div className="kv-box">
                <div className="kv-label">CI State</div>
                <div className="kv-value">{pr.ciState}</div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-title">Review Breakdown</div>
            <div className="pr-item-meta">
              <span>Human approvers: <strong>{pr.reviewStatus.humanApprovers.join(', ') || 'None'}</strong></span>
              <span>Bot approvers: <strong>{pr.reviewStatus.botApprovers.join(', ') || 'None'}</strong></span>
              <span>Human changes requested: <strong>{pr.reviewStatus.humanRequesters.join(', ') || 'None'}</strong></span>
              <span>Bot changes requested: <strong>{pr.reviewStatus.botRequesters.join(', ') || 'None'}</strong></span>
            </div>
          </div>

          <div className="card">
            <div className="card-title">Convergence Signals</div>
            {pr.convergence.converging ? (
              <div className="empty-state">Converging normally — no churn, size, or conflict flags.</div>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {pr.convergence.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {activeTab === 'deps' && (
        <div className="section-list">
          <div className="card">
            <div className="card-title">Waits On ({pr.blockedByPrIds.length})</div>
            {pr.blockedByPrIds.length ? (
              <div className="chain-steps">
                {pr.blockedByPrIds.map((id) =>
                  umbrella.prs[id] ? (
                    <PrCard key={id} pr={umbrella.prs[id]} onClick={() => onSelectPr(id)} />
                  ) : (
                    <div key={id} className="mono">{id}</div>
                  ),
                )}
              </div>
            ) : (
              <div className="empty-state">Root PR — not waiting on any open upstream PR.</div>
            )}
          </div>

          <div className="card">
            <div className="card-title">Blocks ({pr.blocksPrIds.length})</div>
            {pr.blocksPrIds.length ? (
              <div className="chain-steps">
                {pr.blocksPrIds.map((id) =>
                  umbrella.prs[id] ? (
                    <PrCard key={id} pr={umbrella.prs[id]} onClick={() => onSelectPr(id)} />
                  ) : (
                    <div key={id} className="mono">{id}</div>
                  ),
                )}
              </div>
            ) : (
              <div className="empty-state">No open downstream PRs waiting on this PR.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
