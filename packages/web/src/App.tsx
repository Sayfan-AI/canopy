import React, { useEffect, useMemo, useState } from 'react';
import type { DependencyChain, PortfolioSnapshot, PullRequestNode, UmbrellaNode } from '@canopy/core';

type FilterMode =
  | 'all'
  | 'blockers'
  | 'blocked'
  | 'blocked_human'
  | 'blocked_bot'
  | 'approved'
  | 'approved_human'
  | 'approved_bot'
  | 'waiting'
  | 'not_converging';

type Selection =
  | { kind: 'umbrella'; umbrellaKey: string }
  | { kind: 'chain'; umbrellaKey: string; chainId: string }
  | { kind: 'pr'; umbrellaKey: string; prId: string };

const FILTER_OPTIONS: Array<{ id: FilterMode; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'blockers', label: 'Blockers' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'blocked_human', label: 'Blocked: Human' },
  { id: 'blocked_bot', label: 'Blocked: Bot' },
  { id: 'approved', label: 'Approved' },
  { id: 'approved_human', label: 'Approved: Human' },
  { id: 'approved_bot', label: 'Approved: Bot' },
  { id: 'waiting', label: 'Waiting Review' },
  { id: 'not_converging', label: 'Not Converging' },
];

function matchesFilter(pr: PullRequestNode, filter: FilterMode): boolean {
  switch (filter) {
    case 'blockers':
      return pr.isBlocker;
    case 'blocked':
      return pr.reviewStatus.isBlocked;
    case 'blocked_human':
      return pr.reviewStatus.blockedByHuman;
    case 'blocked_bot':
      return pr.reviewStatus.blockedByBot;
    case 'approved':
      return pr.reviewStatus.isApproved;
    case 'approved_human':
      return pr.reviewStatus.approvedByHuman;
    case 'approved_bot':
      return pr.reviewStatus.approvedByBot;
    case 'waiting':
      return pr.reviewStatus.primary === 'waiting_review';
    case 'not_converging':
      return !pr.convergence.converging;
    default:
      return true;
  }
}

function reviewBadgeLabel(primary: PullRequestNode['reviewStatus']['primary']): string {
  switch (primary) {
    case 'blocked_by_human':
      return 'Blocked by human';
    case 'blocked_by_bot':
      return 'Blocked by bot';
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
  if (pr.reviewStatus.isBlocked) return '#d9483b';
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
  const [filter, setFilter] = useState<FilterMode>('all');
  const [expandedUmbrellas, setExpandedUmbrellas] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [activeTab, setActiveTab] = useState<string>('primary');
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
        const initExp: Record<string, boolean> = {};
        for (const u of data.umbrellas) initExp[u.key] = u.status === 'active';
        setExpandedUmbrellas(initExp);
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

  async function handleRefresh() {
    const res = await fetch('/api/refresh', { method: 'POST' });
    if (res.ok) setSnapshot(await res.json());
  }

  function selectItem(next: Selection) {
    setSelection(next);
    setActiveTab('primary');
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
              <label className="toggle-label">
                <input
                  type="checkbox"
                  checked={hideInactive}
                  onChange={(e) => setHideInactive(e.target.checked)}
                />
                Hide inactive umbrellas
              </label>
              {filter !== 'all' && (
                <button type="button" className="chip active" onClick={() => setFilter('all')}>
                  Reset
                </button>
              )}
            </div>
            <div className="chip-row" role="group" aria-label="PR status filters">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`chip ${filter === opt.id ? 'active' : ''}`}
                  onClick={() => setFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <nav className="sidebar-tree" aria-label="Umbrella hierarchy">
            {visibleUmbrellas.map((u) => {
              const isExp = expandedUmbrellas[u.key] ?? true;
              const isUmbSel = selection?.kind === 'umbrella' && selection.umbrellaKey === u.key;
              const filteredPrCount = Object.values(u.prs).filter((p) => matchesFilter(p, filter)).length;
              return (
                <div key={u.key} className="tree-umbrella">
                  <button
                    type="button"
                    className={`tree-row ${isUmbSel ? 'selected' : ''}`}
                    onClick={() => {
                      setExpandedUmbrellas((prev) => ({ ...prev, [u.key]: !isExp }));
                      selectItem({ kind: 'umbrella', umbrellaKey: u.key });
                    }}
                  >
                    <span className="tree-caret">{isExp ? '▾' : '▸'}</span>
                    <span className="dot" style={{ background: u.color }} />
                    <span className="tree-label">{u.shortName}</span>
                    <span className="tree-count num">{filteredPrCount}</span>
                  </button>

                  {isExp && (
                    <div>
                      {u.chains.map((chain) => {
                        const visibleNodes = chain.nodes.filter((n) => matchesFilter(u.prs[n.prId], filter));
                        if (!visibleNodes.length) return null;
                        const isChainSel = selection?.kind === 'chain' && selection.chainId === chain.id;
                        return (
                          <div key={chain.id}>
                            <button
                              type="button"
                              className={`tree-row chain-row ${isChainSel ? 'selected' : ''}`}
                              onClick={() => selectItem({ kind: 'chain', umbrellaKey: u.key, chainId: chain.id })}
                            >
                              <span className="tree-label">{chain.label}</span>
                            </button>
                            {visibleNodes.map((n) => {
                              const pr = u.prs[n.prId];
                              const isPrSel = selection?.kind === 'pr' && selection.prId === pr.id;
                              return (
                                <button
                                  key={pr.id}
                                  type="button"
                                  className={`tree-row pr-row ${isPrSel ? 'selected' : ''}`}
                                  onClick={() => selectItem({ kind: 'pr', umbrellaKey: u.key, prId: pr.id })}
                                >
                                  <span className="dot" style={{ background: statusDotColor(pr) }} />
                                  <span className="tree-label mono">{pr.label}</span>
                                  {pr.isBlocker && <span className="badge badge-blocker">B</span>}
                                </button>
                              );
                            })}
                          </div>
                        );
                      })}
                      {u.standalonePrIds
                        .map((id) => u.prs[id])
                        .filter((pr) => pr && matchesFilter(pr, filter))
                        .map((pr) => {
                          const isPrSel = selection?.kind === 'pr' && selection.prId === pr.id;
                          return (
                            <button
                              key={pr.id}
                              type="button"
                              className={`tree-row pr-row ${isPrSel ? 'selected' : ''}`}
                              onClick={() => selectItem({ kind: 'pr', umbrellaKey: u.key, prId: pr.id })}
                            >
                              <span className="dot" style={{ background: statusDotColor(pr) }} />
                              <span className="tree-label mono">{pr.label}</span>
                              {pr.isBlocker && <span className="badge badge-blocker">B</span>}
                            </button>
                          );
                        })}
                    </div>
                  )}
                </div>
              );
            })}
            {!visibleUmbrellas.length && <div className="empty-state">No umbrellas visible.</div>}
          </nav>
        </aside>

        <main className="detail-pane">
          {!snapshot && <div className="empty-state">Loading portfolio graph...</div>}

          {snapshot && selectedUmbrella && selection?.kind === 'umbrella' && (
            <UmbrellaDetail
              umbrella={selectedUmbrella}
              filter={filter}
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
  return (
    <div className={`pr-item ${pr.isBlocker ? 'is-blocker' : ''}`} onClick={onClick} role="button" tabIndex={0}>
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
            {pr.issueKey}
          </a>
        )}
        <span className={`badge badge-${pr.reviewStatus.primary}`}>
          {reviewBadgeLabel(pr.reviewStatus.primary)}
        </span>
        {pr.isBlocker && <span className="badge badge-blocker">Blocker</span>}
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
        {pr.reviewStatus.botBlockers.length > 0 && (
          <span>Bot CR: {pr.reviewStatus.botBlockers.join(', ')}</span>
        )}
        {pr.reviewStatus.humanBlockers.length > 0 && (
          <span>Human CR: {pr.reviewStatus.humanBlockers.join(', ')}</span>
        )}
        {!pr.convergence.converging && <span>Flags: {pr.convergence.reasons.join(' · ')}</span>}
      </div>
    </div>
  );
}

function UmbrellaDetail({
  umbrella,
  filter,
  activeTab,
  setActiveTab,
  onSelectPr,
  onSelectChain,
}: {
  umbrella: UmbrellaNode;
  filter: FilterMode;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onSelectPr: (id: string) => void;
  onSelectChain: (id: string) => void;
}) {
  const pct = umbrella.counts.totalPrs
    ? Math.round((umbrella.counts.mergedPrs / umbrella.counts.totalPrs) * 100)
    : 0;
  const openPrs = Object.values(umbrella.prs).filter((p) => matchesFilter(p, filter));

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
          <span>Blocked: <strong>{umbrella.counts.blocked}</strong></span>
          <span>Approved: <strong>{umbrella.counts.approved}</strong></span>
          <span>Waiting: <strong>{umbrella.counts.waitingReview}</strong></span>
        </div>
      </section>

      <div className="tab-bar" role="tablist">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'primary' ? 'active' : ''}`}
          onClick={() => setActiveTab('primary')}
        >
          Chains ({umbrella.chains.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'queue' ? 'active' : ''}`}
          onClick={() => setActiveTab('queue')}
        >
          PR Queue ({openPrs.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          Overview
        </button>
      </div>

      {activeTab === 'primary' && (
        <div className="section-list">
          {umbrella.chains.map((chain) => {
            const matching = chain.nodes.filter((n) => matchesFilter(umbrella.prs[n.prId], filter));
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

          {umbrella.standalonePrIds.filter((id) => matchesFilter(umbrella.prs[id], filter)).length > 0 && (
            <div className="card">
              <div className="card-title">
                <span>Standalone Open PRs</span>
              </div>
              <div className="chain-steps">
                {umbrella.standalonePrIds
                  .map((id) => umbrella.prs[id])
                  .filter((pr) => pr && matchesFilter(pr, filter))
                  .map((pr) => (
                    <PrCard key={pr.id} pr={pr} onClick={() => onSelectPr(pr.id)} />
                  ))}
              </div>
            </div>
          )}

          {openPrs.length === 0 && (
            <div className="card">
              <div className="empty-state">No open PRs match the active filter.</div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'queue' && (
        <div className="card">
          <div className="chain-steps">
            {openPrs.length ? (
              openPrs.map((pr) => <PrCard key={pr.id} pr={pr} onClick={() => onSelectPr(pr.id)} />)
            ) : (
              <div className="empty-state">No open PRs match the active filter.</div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'overview' && (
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
              <div className="kv-label">Blocked by Human</div>
              <div className="kv-value">{umbrella.counts.blockedHuman}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Blocked by Bot</div>
              <div className="kv-value">{umbrella.counts.blockedBot}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Not Converging</div>
              <div className="kv-value">{umbrella.counts.notConverging}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Blocker PRs</div>
              <div className="kv-value">{umbrella.counts.blockers}</div>
            </div>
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
          <span className="badge badge-neutral">{umbrella.shortName}</span>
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
              <div className="kv-label">Blocked PRs</div>
              <div className="kv-value">{prs.filter((p) => p.reviewStatus.isBlocked).length}</div>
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
          {pr.isBlocker && <span className="badge badge-blocker">Blocker</span>}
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
              <span>Human blockers: <strong>{pr.reviewStatus.humanBlockers.join(', ') || 'None'}</strong></span>
              <span>Bot blockers: <strong>{pr.reviewStatus.botBlockers.join(', ') || 'None'}</strong></span>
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
