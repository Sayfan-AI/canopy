import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AttentionItem,
  DependencyChain,
  PortfolioSnapshot,
  PullRequestNode,
  UmbrellaNode,
  WorkspaceLeaf,
} from '@canopy/core';

type ReviewFilterId =
  | 'ready_to_merge'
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
      { id: 'ready_to_merge', label: 'Ready to merge' },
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
      { id: 'blocking_downstream', label: 'Blocking downstream PRs (B)' },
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
  | { kind: 'home' }
  | { kind: 'attention' }
  | { kind: 'umbrella'; umbrellaKey: string }
  | { kind: 'chain'; umbrellaKey: string; chainId: string }
  | { kind: 'pr'; umbrellaKey: string; prId: string }
  | { kind: 'workspace'; umbrellaKey: string; workspaceId: string };

interface DragPayload {
  groupKey: string;
  itemId: string;
}

const STARRED_STORAGE_KEY = 'canopy:starred:v1';
const ORDER_STORAGE_KEY = 'canopy:order:v1';
const SCALE_STORAGE_KEY = 'canopy:scale:v1';
const SCALE_STEPS = [0.9, 1.0, 1.1, 1.2, 1.3, 1.4] as const;
const DEFAULT_SCALE = 1.2;

function loadJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function applyCustomOrder<T>(items: T[], getId: (item: T) => string, orderIds?: string[]): T[] {
  if (!orderIds?.length) return items;
  const rank = new Map(orderIds.map((id, idx) => [id, idx]));
  return items.slice().sort((a, b) => {
    const ra = rank.get(getId(a));
    const rb = rank.get(getId(b));
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

function formatHours(hours: number): string {
  if (hours < 1) return '<1h';
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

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
    case 'ready_to_merge':
      return pr.readyToMerge;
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

function reviewBadgeLabel(status: PullRequestNode['reviewStatus']): string {
  switch (status.primary) {
    case 'changes_requested_human':
      return 'Changes requested (human)';
    case 'changes_requested_bot':
      return 'Changes requested (bot)';
    case 'approved_human':
      return status.approvedByBot ? 'Approved (human+bot)' : 'Approved (human)';
    case 'approved_bot':
      return 'Approved (bot)';
    case 'waiting_review':
      return 'Waiting review';
    case 'draft':
      return 'Draft';
  }
}

function computeMarkers(prs: PullRequestNode[]): { hasB: boolean; hasF: boolean; hasNC: boolean } {
  let hasB = false;
  let hasF = false;
  let hasNC = false;
  for (const pr of prs) {
    if (pr.isBlockingDownstream) hasB = true;
    if (pr.ciState === 'FAILURE') hasF = true;
    if (!pr.convergence.converging) hasNC = true;
    if (hasB && hasF && hasNC) break;
  }
  return { hasB, hasF, hasNC };
}

function MarkerBadges({ hasB, hasF, hasNC }: { hasB: boolean; hasF: boolean; hasNC: boolean }) {
  if (!hasB && !hasF && !hasNC) return null;
  return (
    <span className="tree-markers">
      {hasB && (
        <span className="badge badge-marker-b" title="Blocking downstream PRs">
          B
        </span>
      )}
      {hasF && (
        <span className="badge badge-marker-f" title="CI failing">
          F
        </span>
      )}
      {hasNC && (
        <span className="badge badge-marker-nc" title="Not converging">
          NC
        </span>
      )}
    </span>
  );
}

function statusDotColor(pr: PullRequestNode): string {
  if (pr.reviewStatus.hasChangesRequested) return '#d9483b';
  if (pr.reviewStatus.approvedByHuman) return '#27ae60';
  if (pr.reviewStatus.approvedByBot) return '#38a169';
  if (pr.reviewStatus.primary === 'waiting_review') return '#d9822b';
  return '#848378';
}

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = loadJsonStorage<string>('canopy.theme.v1', '');
    return saved === 'light' || saved === 'dark' ? saved : 'dark';
  });
  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem('canopy.theme.v1', JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);
  const [uiScale, setUiScale] = useState<number>(() => {
    const saved = loadJsonStorage<number>(SCALE_STORAGE_KEY, DEFAULT_SCALE);
    return typeof saved === 'number' && saved >= 0.8 && saved <= 1.6 ? saved : DEFAULT_SCALE;
  });
  const [snapshot, setSnapshot] = useState<PortfolioSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [hideInactive, setHideInactive] = useState(true);
  const [starredOnly, setStarredOnly] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [activeFilters, setActiveFilters] = useState<Set<FilterId>>(() => new Set());
  const [starred, setStarred] = useState<Set<string>>(
    () => new Set(loadJsonStorage<string[]>(STARRED_STORAGE_KEY, [])),
  );
  const [customOrder, setCustomOrder] = useState<Record<string, string[]>>(() =>
    loadJsonStorage<Record<string, string[]>>(ORDER_STORAGE_KEY, {}),
  );
  const [dragState, setDragState] = useState<DragPayload | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [expandedUmbrellas, setExpandedUmbrellas] = useState<Record<string, boolean>>({});
  const [expandedChains, setExpandedChains] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Selection>({ kind: 'home' });
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = loadJsonStorage<number>('canopy.sidebarWidth.v1', 340);
    return Number.isFinite(saved) ? Math.min(1400, Math.max(240, saved)) : 340;
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);

  const startSidebarResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      setResizingSidebar(true);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMove = (ev: MouseEvent) => {
        const scale = uiScale || 1;
        const maxWidth = Math.max(1200, Math.floor((window.innerWidth / scale) * 0.8));
        const delta = (ev.clientX - startX) / scale;
        const next = Math.round(Math.min(maxWidth, Math.max(240, startWidth + delta)));
        setSidebarWidth(next);
      };
      const onUp = () => {
        setResizingSidebar(false);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [sidebarWidth, uiScale],
  );

  useEffect(() => {
    try {
      window.localStorage.setItem('canopy.sidebarWidth.v1', JSON.stringify(sidebarWidth));
    } catch {
      // ignore storage errors
    }
  }, [sidebarWidth]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--ui-scale', String(uiScale));
    (document.documentElement.style as CSSStyleDeclaration & { zoom: string }).zoom = String(uiScale);
    try {
      window.localStorage.setItem(SCALE_STORAGE_KEY, JSON.stringify(uiScale));
    } catch {
      // ignore storage errors
    }
  }, [uiScale]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STARRED_STORAGE_KEY, JSON.stringify(Array.from(starred)));
    } catch {
      // ignore storage errors
    }
  }, [starred]);

  useEffect(() => {
    try {
      window.localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(customOrder));
    } catch {
      // ignore storage errors
    }
  }, [customOrder]);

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
          initUmb[u.key] = u.status === 'active' && !u.isSynthetic;
          for (const c of u.chains) initChain[c.id] = true;
        }
        setExpandedUmbrellas(initUmb);
        setExpandedChains(initChain);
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

  function toggleStar(starKey: string, e: React.MouseEvent) {
    e.stopPropagation();
    setStarred((prev) => {
      const next = new Set(prev);
      if (next.has(starKey)) next.delete(starKey);
      else next.add(starKey);
      return next;
    });
  }

  function handleDrop(groupKey: string, targetId: string, currentIds: string[]) {
    setDragOverKey(null);
    if (!dragState || dragState.groupKey !== groupKey || dragState.itemId === targetId) {
      setDragState(null);
      return;
    }
    const list = currentIds.filter((id) => id !== dragState.itemId);
    const targetIdx = list.indexOf(targetId);
    if (targetIdx < 0) {
      setDragState(null);
      return;
    }
    list.splice(targetIdx, 0, dragState.itemId);
    setCustomOrder((prev) => ({ ...prev, [groupKey]: list }));
    setDragState(null);
  }

  function isUmbrellaStarVisible(u: UmbrellaNode): boolean {
    if (!starredOnly) return true;
    if (starred.has(`u:${u.key}`)) return true;
    if (u.chains.some((c) => starred.has(`c:${c.id}`))) return true;
    return Object.keys(u.prs).some((prId) => starred.has(`p:${prId}`));
  }

  function isChainStarVisible(u: UmbrellaNode, c: DependencyChain): boolean {
    if (!starredOnly) return true;
    if (starred.has(`u:${u.key}`) || starred.has(`c:${c.id}`)) return true;
    if (c.nodes.some((n) => starred.has(`p:${n.prId}`))) return true;
    return (c.workspaces ?? []).some((w) => starred.has(`w:${w.id}`));
  }

  function isPrStarVisible(u: UmbrellaNode, prId: string, chainId?: string): boolean {
    if (!starredOnly) return true;
    if (starred.has(`u:${u.key}`) || starred.has(`p:${prId}`)) return true;
    if (chainId && starred.has(`c:${chainId}`)) return true;
    return false;
  }

  const visibleUmbrellas = useMemo(() => {
    if (!snapshot) return [];
    const filtered = snapshot.umbrellas.filter((u) => {
      if (hideInactive && (u.status !== 'active' || u.counts.openPrs === 0)) return false;
      if (!isUmbrellaStarVisible(u)) return false;
      return true;
    });
    return applyCustomOrder(filtered, (u) => u.key, customOrder['umbrellas']);
  }, [snapshot, hideInactive, starredOnly, starred, customOrder]);

  function toggleFilter(id: FilterId) {
    setActiveFilters((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleDismissAttention(id: string) {
    await fetch(`/api/attention/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async function handleManualRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await fetch('/api/refresh', { method: 'POST' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const next = (await res.json()) as PortfolioSnapshot;
      setSnapshot(next);
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : 'Refresh failed');
    } finally {
      setRefreshing(false);
    }
  }

  function selectItem(next: Selection) {
    setSelection(next);
    setActiveTab(next.kind === 'umbrella' ? 'overview' : 'primary');
    setMobileSidebarOpen(false);

    if (next.kind === 'umbrella') {
      setExpandedUmbrellas((prev) => ({ ...prev, [next.umbrellaKey]: true }));
    } else if (next.kind === 'chain') {
      setExpandedUmbrellas((prev) => ({ ...prev, [next.umbrellaKey]: true }));
      setExpandedChains((prev) => ({ ...prev, [next.chainId]: true }));
    } else if (next.kind === 'pr') {
      setExpandedUmbrellas((prev) => ({ ...prev, [next.umbrellaKey]: true }));
      const umb = snapshot?.umbrellas.find((u) => u.key === next.umbrellaKey);
      const parentChain = umb?.chains.find((c) => c.nodes.some((n) => n.prId === next.prId));
      if (parentChain) {
        setExpandedChains((prev) => ({ ...prev, [parentChain.id]: true }));
      }
    } else if (next.kind === 'workspace') {
      setExpandedUmbrellas((prev) => ({ ...prev, [next.umbrellaKey]: true }));
      setExpandedChains((prev) => ({ ...prev, [`${next.umbrellaKey}:__workspaces__`]: true }));
    }
  }

  useEffect(() => {
    const el = document.querySelector('.sidebar-tree .tree-row.selected');
    if (el) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [selection]);

  const selectedUmbrella: UmbrellaNode | undefined = useMemo(() => {
    if (!snapshot || selection.kind === 'home' || selection.kind === 'attention') return undefined;
    return snapshot.umbrellas.find((u) => u.key === selection.umbrellaKey);
  }, [snapshot, selection]);

  const selectedChain: DependencyChain | undefined =
    selection.kind === 'chain' && selectedUmbrella
      ? selectedUmbrella.chains.find((c) => c.id === selection.chainId)
      : undefined;

  const selectedPr: PullRequestNode | undefined =
    selection.kind === 'pr' && selectedUmbrella ? selectedUmbrella.prs[selection.prId] : undefined;

  const selectedWorkspace: WorkspaceLeaf | undefined =
    selection.kind === 'workspace' && selectedUmbrella
      ? [
          ...(selectedUmbrella.workspaces ?? []),
          ...selectedUmbrella.chains.flatMap((c) => c.workspaces ?? []),
        ].find((w) => w.id === selection.workspaceId)
      : undefined;

  function matchesScopedFilter(pr: PullRequestNode, umbrellaKey: string, chainId?: string): boolean {
    if (activeFilters.size === 0) return true;
    if (selection.kind === 'home' || selection.kind === 'attention') {
      return matchesActiveFilters(pr, activeFilters);
    }
    if (selection.kind === 'umbrella') {
      if (selection.umbrellaKey !== umbrellaKey) return true;
      return matchesActiveFilters(pr, activeFilters);
    }
    if (selection.kind === 'chain') {
      if (selection.umbrellaKey !== umbrellaKey || selection.chainId !== chainId) return true;
      return matchesActiveFilters(pr, activeFilters);
    }
    return true;
  }

  const filterScopeLabel =
    selection.kind === 'chain' && selectedChain
      ? selectedChain.label
      : selection.kind === 'umbrella' && selectedUmbrella
        ? selectedUmbrella.shortName
        : selection.kind === 'pr' && selectedPr
          ? selectedPr.label
          : 'All umbrellas';

  const attentionItems = snapshot?.attention ?? [];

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
          <button
            type="button"
            className="brand"
            style={{ background: 'transparent', border: 'none', cursor: 'pointer', padding: 0, color: 'inherit' }}
            onClick={() => selectItem({ kind: 'home' })}
            title="All umbrellas overview"
          >
            <span className="brand-mark" />
            <span>Canopy</span>
          </button>
          <button
            type="button"
            className={`btn ${selection.kind === 'home' ? 'active' : ''}`}
            onClick={() => selectItem({ kind: 'home' })}
            aria-label="Home — All umbrellas"
            title="Home — All umbrellas"
            style={{ padding: '5px 8px' }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 10.5L12 3l9 7.5" />
              <path d="M5 9.5V20a1 1 0 0 0 1 1h4.5v-6h3v6H18a1 1 0 0 0 1-1V9.5" />
            </svg>
          </button>
          {snapshot?.mode === 'demo' && <span className="mode-pill">{snapshot.mode}</span>}
        </div>
        <div className="topbar-right">
          {attentionItems.length > 0 && (
            <button
              type="button"
              className={`btn attention-btn ${selection.kind === 'attention' ? 'active' : ''}`}
              onClick={() => selectItem({ kind: 'attention' })}
            >
              <span className="dot" style={{ background: '#d9483b' }} />
              <span>Waiting on you ({attentionItems.length})</span>
            </button>
          )}
          {!sseConnected && (
            <span className="live-status" title="Connection to Canopy backend lost; retrying">
              <span className="live-dot disconnected" />
              <span className="live-status-text">Reconnecting</span>
            </span>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => void handleManualRefresh()}
            disabled={refreshing}
            aria-label={refreshing ? 'Refreshing data' : 'Refresh data'}
            title={
              refreshing
                ? 'Refreshing data...'
                : refreshError
                  ? `Refresh failed (${refreshError}) — click to retry`
                  : snapshot?.generatedAt
                    ? `Refresh data now (last updated ${new Date(snapshot.generatedAt).toLocaleTimeString()})`
                    : 'Refresh data now'
            }
            style={{ padding: '5px 8px', ...(refreshError ? { borderColor: '#d9483b', color: '#d9483b' } : {}) }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={refreshing ? 'canopy-spin' : undefined}
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
          </button>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }} role="group" aria-label="Text size">
            <button
              type="button"
              className="btn"
              style={{ padding: '4px 7px', fontSize: 12 }}
              disabled={uiScale <= SCALE_STEPS[0]}
              onClick={() => {
                const idx = SCALE_STEPS.findIndex((s) => s >= uiScale - 0.001);
                const prevIdx = Math.max(0, (idx === -1 ? SCALE_STEPS.length - 1 : idx) - 1);
                setUiScale(SCALE_STEPS[prevIdx]);
              }}
              title="Decrease text size"
              aria-label="Decrease text size"
            >
              A-
            </button>
            <button
              type="button"
              className="btn"
              style={{ padding: '4px 7px', fontSize: 12 }}
              disabled={uiScale >= SCALE_STEPS[SCALE_STEPS.length - 1]}
              onClick={() => {
                const idx = SCALE_STEPS.findIndex((s) => s >= uiScale - 0.001);
                const nextIdx = Math.min(SCALE_STEPS.length - 1, (idx === -1 ? 0 : idx) + 1);
                setUiScale(SCALE_STEPS[nextIdx]);
              }}
              title={`Increase text size (current: ${Math.round(uiScale * 100)}%)`}
              aria-label="Increase text size"
            >
              A+
            </button>
          </div>
          <button
            type="button"
            className="btn"
            onClick={toggleTheme}
            aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
            title={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
            style={{ padding: '5px 8px' }}
          >
            {theme === 'light' ? (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
            )}
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside
          className={`sidebar ${mobileSidebarOpen ? 'mobile-open' : ''}`}
          style={{ width: sidebarWidth, flex: `0 0 ${sidebarWidth}px` }}
        >
          <div className="sidebar-controls">
            <div className="control-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className={`btn filter-drawer-btn ${filtersOpen || activeFilters.size > 0 ? 'active' : ''}`}
                  onClick={() => setFiltersOpen((v) => !v)}
                  aria-expanded={filtersOpen}
                >
                  <Chevron open={filtersOpen} />
                  <span>Filters{activeFilters.size > 0 ? ` (${activeFilters.size})` : ''}</span>
                </button>
                <button
                  type="button"
                  className={`btn filter-drawer-btn ${starredOnly ? 'active' : ''}`}
                  onClick={() => setStarredOnly((v) => !v)}
                  title="Show only starred umbrellas, chains, or PRs"
                >
                  ★ Starred
                </button>
              </div>
              {activeFilters.size > 0 && (
                <button type="button" className="link-btn" onClick={() => setActiveFilters(new Set())}>
                  Clear
                </button>
              )}
            </div>

            {filtersOpen && (
              <div className="filter-drawer" role="group" aria-label="Filter PRs">
                <div className="drawer-group">
                  <div className="drawer-group-title">Scope: {filterScopeLabel}</div>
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
              const isUmbSel = selection.kind === 'umbrella' && selection.umbrellaKey === u.key;
              const prToChainId = new Map<string, string>();
              for (const c of u.chains) {
                for (const n of c.nodes) prToChainId.set(n.prId, c.id);
              }
              const filteredPrs = Object.values(u.prs).filter((p) =>
                matchesScopedFilter(p, u.key, prToChainId.get(p.id)),
              );
              const umbMarkers = computeMarkers(filteredPrs);
              const umbIds = visibleUmbrellas.map((x) => x.key);
              const umbStarKey = `u:${u.key}`;
              const orderedChains = applyCustomOrder(u.chains, (c) => c.id, customOrder[`chains:${u.key}`]);
              const orderedStandalone = applyCustomOrder(
                u.standalonePrIds,
                (id) => id,
                customOrder[`standalone:${u.key}`],
              );

              return (
                <div key={u.key} className="tree-umbrella">
                  <div
                    className={`tree-row ${isUmbSel ? 'selected' : ''} ${dragOverKey === `umb:${u.key}` ? 'drag-over' : ''}`}
                    draggable
                    onDragStart={() => setDragState({ groupKey: 'umbrellas', itemId: u.key })}
                    onDragOver={(e) => {
                      if (dragState?.groupKey === 'umbrellas') {
                        e.preventDefault();
                        setDragOverKey(`umb:${u.key}`);
                      }
                    }}
                    onDragLeave={() => setDragOverKey(null)}
                    onDrop={() => handleDrop('umbrellas', u.key, umbIds)}
                  >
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
                      <span className="tree-label" title={u.title}>{u.shortName}</span>
                    </button>
                    {!u.isSynthetic && u.url && (
                      <a
                        className="tree-issue-link mono"
                        href={u.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`Open ${u.key}`}
                      >
                        {u.key}
                      </a>
                    )}
                    {!isUmbExp && <MarkerBadges {...umbMarkers} />}
                    <button
                      type="button"
                      className={`star-btn ${starred.has(umbStarKey) ? 'starred' : ''}`}
                      onClick={(e) => toggleStar(umbStarKey, e)}
                      aria-label={`Star ${u.shortName}`}
                    >
                      {starred.has(umbStarKey) ? '★' : '☆'}
                    </button>
                    <span className="tree-count num">{filteredPrs.length}</span>
                  </div>

                  {isUmbExp && (
                    <div>
                      {orderedChains.map((chain) => {
                        if (!isChainStarVisible(u, chain)) return null;
                        const visibleNodes = chain.nodes.filter(
                          (n) =>
                            matchesScopedFilter(u.prs[n.prId], u.key, chain.id) &&
                            isPrStarVisible(u, n.prId, chain.id),
                        );
                        if (!visibleNodes.length && !(selection.kind === 'chain' && selection.chainId === chain.id)) {
                          return null;
                        }
                        const isChainExp = expandedChains[chain.id] ?? true;
                        const isChainSel = selection.kind === 'chain' && selection.chainId === chain.id;
                        const chainMarkers = computeMarkers(visibleNodes.map((n) => u.prs[n.prId]));
                        const chainGroupKey = `chains:${u.key}`;
                        const chainIds = orderedChains.map((c) => c.id);
                        const chainStarKey = `c:${chain.id}`;

                        return (
                          <div key={chain.id}>
                            <div
                              className={`tree-row chain-row ${isChainSel ? 'selected' : ''} ${dragOverKey === `ch:${chain.id}` ? 'drag-over' : ''}`}
                              draggable
                              onDragStart={() => setDragState({ groupKey: chainGroupKey, itemId: chain.id })}
                              onDragOver={(e) => {
                                if (dragState?.groupKey === chainGroupKey) {
                                  e.preventDefault();
                                  setDragOverKey(`ch:${chain.id}`);
                                }
                              }}
                              onDragLeave={() => setDragOverKey(null)}
                              onDrop={() => handleDrop(chainGroupKey, chain.id, chainIds)}
                            >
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
                              {!isChainExp && <MarkerBadges {...chainMarkers} />}
                              <button
                                type="button"
                                className={`star-btn ${starred.has(chainStarKey) ? 'starred' : ''}`}
                                onClick={(e) => toggleStar(chainStarKey, e)}
                                aria-label={`Star ${chain.label}`}
                              >
                                {starred.has(chainStarKey) ? '★' : '☆'}
                              </button>
                            </div>

                            {isChainExp &&
                              visibleNodes.map((n) => {
                                const pr = u.prs[n.prId];
                                const isPrSel = selection?.kind === 'pr' && selection.prId === pr.id;
                                const prStarKey = `p:${pr.id}`;
                                return (
                                  <div key={pr.id} className={`tree-row pr-row ${isPrSel ? 'selected' : ''}`}>
                                    <button
                                      type="button"
                                      className="tree-select-btn"
                                      onClick={() => selectItem({ kind: 'pr', umbrellaKey: u.key, prId: pr.id })}
                                    >
                                      <span className="dot" style={{ background: statusDotColor(pr) }} />
                                      <span className="tree-label" title={pr.title}>{pr.title}</span>
                                    </button>
                                    <span className="tree-pr-ref mono">
                                      <a
                                        className="tree-issue-link mono"
                                        href={pr.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title={`Open ${pr.label}`}
                                      >
                                        #{pr.number}
                                      </a>
                                      {pr.issueKey && (
                                        <>
                                          <span className="tree-ref-sep">/</span>
                                          <a
                                            className="tree-issue-link mono"
                                            href={pr.issueUrl ?? pr.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            title={`Open ${pr.issueKey}`}
                                          >
                                            {pr.issueKey}
                                          </a>
                                        </>
                                      )}
                                    </span>
                                    <MarkerBadges {...computeMarkers([pr])} />
                                    <button
                                      type="button"
                                      className={`star-btn ${starred.has(prStarKey) ? 'starred' : ''}`}
                                      onClick={(e) => toggleStar(prStarKey, e)}
                                      aria-label={`Star ${pr.label}`}
                                    >
                                      {starred.has(prStarKey) ? '★' : '☆'}
                                    </button>
                                  </div>
                                );
                              })}
                            {isChainExp &&
                              activeFilters.size === 0 &&
                              (chain.workspaces ?? [])
                                .filter(
                                  (ws) =>
                                    !starredOnly ||
                                    starred.has(`u:${u.key}`) ||
                                    starred.has(`c:${chain.id}`) ||
                                    starred.has(`w:${ws.id}`),
                                )
                                .map((ws) => {
                                  const isWsSel =
                                    selection?.kind === 'workspace' && selection.workspaceId === ws.id;
                                  const wsStarKey = `w:${ws.id}`;
                                  return (
                                    <div
                                      key={ws.id}
                                      className={`tree-row pr-row workspace-row ${isWsSel ? 'selected' : ''}`}
                                    >
                                      <button
                                        type="button"
                                        className="tree-select-btn"
                                        onClick={() =>
                                          selectItem({
                                            kind: 'workspace',
                                            umbrellaKey: u.key,
                                            workspaceId: ws.id,
                                          })
                                        }
                                      >
                                        <span className="dot dot-workspace" title="Workspace without a PR" />
                                        <span className="tree-label" title={ws.issueTitle}>
                                          {ws.issueTitle}
                                        </span>
                                      </button>
                                      {ws.issueUrl ? (
                                        <a
                                          className="tree-issue-link mono"
                                          href={ws.issueUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          title={`Open ${ws.issueKey}`}
                                        >
                                          {ws.issueKey}
                                        </a>
                                      ) : (
                                        <span className="tree-issue-link mono">{ws.issueKey}</span>
                                      )}
                                      <span className="badge badge-no-pr" title="Workspace without an associated PR">
                                        No PR
                                      </span>
                                      <button
                                        type="button"
                                        className={`star-btn ${starred.has(wsStarKey) ? 'starred' : ''}`}
                                        onClick={(e) => toggleStar(wsStarKey, e)}
                                        aria-label={`Star ${ws.issueKey}`}
                                      >
                                        {starred.has(wsStarKey) ? '★' : '☆'}
                                      </button>
                                    </div>
                                  );
                                })}
                          </div>
                        );
                      })}

                      {orderedStandalone
                        .map((id) => u.prs[id])
                        .filter(
                          (pr) =>
                            pr && matchesScopedFilter(pr, u.key) && isPrStarVisible(u, pr.id),
                        )
                        .map((pr) => {
                          const isPrSel = selection?.kind === 'pr' && selection.prId === pr.id;
                          const prGroupKey = `standalone:${u.key}`;
                          const prStarKey = `p:${pr.id}`;
                          return (
                            <div
                              key={pr.id}
                              className={`tree-row pr-row ${isPrSel ? 'selected' : ''} ${dragOverKey === `pr:${pr.id}` ? 'drag-over' : ''}`}
                              draggable
                              onDragStart={() => setDragState({ groupKey: prGroupKey, itemId: pr.id })}
                              onDragOver={(e) => {
                                if (dragState?.groupKey === prGroupKey) {
                                  e.preventDefault();
                                  setDragOverKey(`pr:${pr.id}`);
                                }
                              }}
                              onDragLeave={() => setDragOverKey(null)}
                              onDrop={() => handleDrop(prGroupKey, pr.id, orderedStandalone)}
                            >
                              <button
                                type="button"
                                className="tree-select-btn"
                                onClick={() => selectItem({ kind: 'pr', umbrellaKey: u.key, prId: pr.id })}
                              >
                                <span className="dot" style={{ background: statusDotColor(pr) }} />
                                <span className="tree-label" title={pr.title}>{pr.title}</span>
                              </button>
                              <span className="tree-pr-ref mono">
                                <a
                                  className="tree-issue-link mono"
                                  href={pr.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={`Open ${pr.label}`}
                                >
                                  #{pr.number}
                                </a>
                                {pr.issueKey && (
                                  <>
                                    <span className="tree-ref-sep">/</span>
                                    <a
                                      className="tree-issue-link mono"
                                      href={pr.issueUrl ?? pr.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      title={`Open ${pr.issueKey}`}
                                    >
                                      {pr.issueKey}
                                    </a>
                                  </>
                                )}
                              </span>
                              <MarkerBadges {...computeMarkers([pr])} />
                              <button
                                type="button"
                                className={`star-btn ${starred.has(prStarKey) ? 'starred' : ''}`}
                                onClick={(e) => toggleStar(prStarKey, e)}
                                aria-label={`Star ${pr.label}`}
                              >
                                {starred.has(prStarKey) ? '★' : '☆'}
                              </button>
                            </div>
                          );
                        })}

                      {activeFilters.size === 0 &&
                        (() => {
                          const visibleWorkspaces = (u.workspaces ?? []).filter(
                            (ws) => !starredOnly || starred.has(`u:${u.key}`) || starred.has(`w:${ws.id}`),
                          );
                          if (visibleWorkspaces.length === 0) return null;
                          const wsGroupId = `${u.key}:__workspaces__`;
                          const isWsGroupExp = Boolean(expandedChains[wsGroupId]);
                          return (
                            <div key={wsGroupId} className="tree-group">
                              <div className="tree-row chain-row workspace-group-row">
                                <button
                                  type="button"
                                  className="chevron-btn"
                                  onClick={() =>
                                    setExpandedChains((prev) => ({ ...prev, [wsGroupId]: !prev[wsGroupId] }))
                                  }
                                  aria-expanded={isWsGroupExp}
                                  aria-label={isWsGroupExp ? 'Collapse non-PR workspaces' : 'Expand non-PR workspaces'}
                                >
                                  <Chevron open={isWsGroupExp} />
                                </button>
                                <button
                                  type="button"
                                  className="tree-select-btn"
                                  onClick={() =>
                                    setExpandedChains((prev) => ({ ...prev, [wsGroupId]: !prev[wsGroupId] }))
                                  }
                                >
                                  <span className="tree-label">Workspaces (No PR)</span>
                                </button>
                                <span className="badge badge-no-pr num">{visibleWorkspaces.length}</span>
                              </div>

                              {isWsGroupExp &&
                                visibleWorkspaces.map((ws) => {
                                  const isWsSel = selection?.kind === 'workspace' && selection.workspaceId === ws.id;
                                  const wsStarKey = `w:${ws.id}`;
                                  return (
                                    <div key={ws.id} className={`tree-row pr-row workspace-row ${isWsSel ? 'selected' : ''}`}>
                                      <button
                                        type="button"
                                        className="tree-select-btn"
                                        onClick={() => selectItem({ kind: 'workspace', umbrellaKey: u.key, workspaceId: ws.id })}
                                      >
                                        <span className="dot dot-workspace" title="Workspace without a PR" />
                                        <span className="tree-label" title={ws.issueTitle}>{ws.issueTitle}</span>
                                      </button>
                                      {ws.issueUrl ? (
                                        <a
                                          className="tree-issue-link mono"
                                          href={ws.issueUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          title={`Open ${ws.issueKey}`}
                                        >
                                          {ws.issueKey}
                                        </a>
                                      ) : (
                                        <span className="tree-issue-link mono">{ws.issueKey}</span>
                                      )}
                                      <span className="badge badge-no-pr" title="Workspace without an associated PR">
                                        No PR
                                      </span>
                                      <button
                                        type="button"
                                        className={`star-btn ${starred.has(wsStarKey) ? 'starred' : ''}`}
                                        onClick={(e) => toggleStar(wsStarKey, e)}
                                        aria-label={`Star ${ws.issueKey}`}
                                      >
                                        {starred.has(wsStarKey) ? '★' : '☆'}
                                      </button>
                                    </div>
                                  );
                                })}
                            </div>
                          );
                        })()}
                    </div>
                  )}
                </div>
              );
            })}
            {!visibleUmbrellas.length && (
              <div className="empty-state">
                {starredOnly ? 'No starred items match.' : 'No umbrellas visible.'}
              </div>
            )}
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

        <div
          className={`sidebar-resizer ${resizingSidebar ? 'resizing' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          title="Drag to resize sidebar (double-click to reset)"
          onMouseDown={startSidebarResize}
          onDoubleClick={() => setSidebarWidth(340)}
        />

        <main className="detail-pane">
          {!snapshot && <div className="empty-state">Loading portfolio graph...</div>}

          {snapshot && selection.kind === 'home' && (
            <HomeDetail
              umbrellas={visibleUmbrellas}
              activeFilters={activeFilters}
              onSelectUmbrella={(umbrellaKey) => selectItem({ kind: 'umbrella', umbrellaKey })}
            />
          )}

          {snapshot && selection.kind === 'attention' && (
            <AttentionDetail
              items={attentionItems}
              snapshot={snapshot}
              onJumpToPr={(umbrellaKey, prId) => selectItem({ kind: 'pr', umbrellaKey, prId })}
              onJumpToUmbrella={(umbrellaKey) => selectItem({ kind: 'umbrella', umbrellaKey })}
              onDismiss={handleDismissAttention}
            />
          )}

          {snapshot && selectedUmbrella && selection.kind === 'umbrella' && (
            <UmbrellaDetail
              umbrella={selectedUmbrella}
              activeFilters={activeFilters}
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onGoHome={() => selectItem({ kind: 'home' })}
              onSelectPr={(prId) => selectItem({ kind: 'pr', umbrellaKey: selectedUmbrella.key, prId })}
              onSelectChain={(chainId) => selectItem({ kind: 'chain', umbrellaKey: selectedUmbrella.key, chainId })}
              onSelectWorkspace={(workspaceId) =>
                selectItem({ kind: 'workspace', umbrellaKey: selectedUmbrella.key, workspaceId })
              }
            />
          )}

          {snapshot && selectedUmbrella && selectedChain && selection.kind === 'chain' && (
            <ChainDetail
              umbrella={selectedUmbrella}
              chain={selectedChain}
              activeFilters={activeFilters}
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onGoHome={() => selectItem({ kind: 'home' })}
              onGoUmbrella={() => selectItem({ kind: 'umbrella', umbrellaKey: selectedUmbrella.key })}
              onSelectPr={(prId) => selectItem({ kind: 'pr', umbrellaKey: selectedUmbrella.key, prId })}
            />
          )}

          {snapshot && selectedUmbrella && selectedPr && selection.kind === 'pr' && (
            <PrDetail
              umbrella={selectedUmbrella}
              pr={selectedPr}
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onGoHome={() => selectItem({ kind: 'home' })}
              onGoUmbrella={() => selectItem({ kind: 'umbrella', umbrellaKey: selectedUmbrella.key })}
              onGoChain={(chainId) => selectItem({ kind: 'chain', umbrellaKey: selectedUmbrella.key, chainId })}
              onSelectPr={(prId) => selectItem({ kind: 'pr', umbrellaKey: selectedUmbrella.key, prId })}
            />
          )}

          {snapshot && selectedUmbrella && selectedWorkspace && selection.kind === 'workspace' && (
            <WorkspaceDetail
              umbrella={selectedUmbrella}
              workspace={selectedWorkspace}
              onGoHome={() => selectItem({ kind: 'home' })}
              onGoUmbrella={() => selectItem({ kind: 'umbrella', umbrellaKey: selectedUmbrella.key })}
            />
          )}
        </main>
      </div>
    </div>
  );
}

function HomeDetail({
  umbrellas,
  activeFilters,
  onSelectUmbrella,
}: {
  umbrellas: UmbrellaNode[];
  activeFilters: Set<FilterId>;
  onSelectUmbrella: (umbrellaKey: string) => void;
}) {
  const allMatchingPrs = umbrellas.flatMap((u) =>
    Object.values(u.prs).filter((p) => matchesActiveFilters(p, activeFilters)),
  );
  const readyCount = allMatchingPrs.filter((p) => p.readyToMerge).length;
  const changesReqCount = allMatchingPrs.filter((p) => p.reviewStatus.hasChangesRequested).length;
  const blockingCount = allMatchingPrs.filter((p) => p.isBlockingDownstream).length;
  const ciFailCount = allMatchingPrs.filter((p) => p.ciState === 'FAILURE').length;
  const ncCount = allMatchingPrs.filter((p) => !p.convergence.converging).length;

  return (
    <div>
      <section className="detail-header">
        <div className="detail-title-row">
          <h1>All Umbrellas</h1>
          <span className="badge badge-neutral num">{umbrellas.length}</span>
        </div>
        <p className="detail-desc">
          Portfolio overview across all visible umbrellas. Select any umbrella, chain, or PR on the left to drill in.
        </p>
      </section>

      <div className="section-list">
        <div className="card">
          <div className="kv-grid num">
            <div className="kv-box">
              <div className="kv-label">Open PRs</div>
              <div className="kv-value">{allMatchingPrs.length}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Ready to Merge</div>
              <div className="kv-value">{readyCount}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Changes Requested</div>
              <div className="kv-value">{changesReqCount}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Blocking Downstream</div>
              <div className="kv-value">{blockingCount}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">CI Failing</div>
              <div className="kv-value">{ciFailCount}</div>
            </div>
            <div className="kv-box">
              <div className="kv-label">Not Converging</div>
              <div className="kv-value">{ncCount}</div>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>Umbrellas</span>
          </div>
          <div className="chain-steps">
            {umbrellas.map((u) => {
              const matching = Object.values(u.prs).filter((p) => matchesActiveFilters(p, activeFilters));
              if (activeFilters.size > 0 && matching.length === 0) return null;
              const pct = u.counts.totalPrs ? Math.round((u.counts.mergedPrs / u.counts.totalPrs) * 100) : 0;
              const markers = computeMarkers(matching);
              return (
                <div
                  key={u.key}
                  className="pr-item"
                  onClick={() => onSelectUmbrella(u.key)}
                  role="button"
                  tabIndex={0}
                >
                  <div className="pr-item-top">
                    <span className="dot" style={{ background: u.color }} />
                    <strong>{u.title}</strong>
                    {!u.isSynthetic && u.url && (
                      <a
                        className="badge badge-neutral mono"
                        href={u.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {u.key} ↗
                      </a>
                    )}
                    <MarkerBadges {...markers} />
                    <span className="mono num" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>
                      {matching.length} open · {u.chains.length} {u.chains.length === 1 ? 'chain' : 'chains'}
                    </span>
                  </div>
                  <div className="chain-desc">{u.description}</div>
                  {!u.isSynthetic && (
                    <div className="progress-strip num" style={{ marginTop: 8 }}>
                      <span>
                        Merged: <strong>{u.counts.mergedPrs}</strong> / {u.counts.totalPrs} ({pct}%)
                      </span>
                      <div className="progress-bar-bg">
                        <div className="progress-bar-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <span>Ready: <strong>{matching.filter((p) => p.readyToMerge).length}</strong></span>
                    </div>
                  )}
                </div>
              );
            })}
            {umbrellas.length === 0 && <div className="empty-state">No umbrellas visible.</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

function AttentionDetail({
  items,
  snapshot,
  onJumpToPr,
  onJumpToUmbrella,
  onDismiss,
}: {
  items: AttentionItem[];
  snapshot: PortfolioSnapshot;
  onJumpToPr: (umbrellaKey: string, prId: string) => void;
  onJumpToUmbrella: (umbrellaKey: string) => void;
  onDismiss: (id: string) => void;
}) {
  return (
    <div>
      <section className="detail-header">
        <div className="detail-title-row">
          <h1>Sessions Waiting on You</h1>
          <span className="badge badge-waiting_review num">{items.length}</span>
        </div>
        <p className="detail-desc">
          Agent sessions reported via <span className="mono">POST /api/attention</span> that need your decision to unblock work.
        </p>
      </section>

      <div className="section-list">
        {items.length ? (
          items.map((item) => {
            const umb = item.umbrellaKey
              ? snapshot.umbrellas.find((u) => u.key === item.umbrellaKey)
              : undefined;
            const pr = umb && item.prId ? umb.prs[item.prId] : undefined;
            return (
              <div key={item.id} className="card">
                <div className="pr-item-top" style={{ marginBottom: 8 }}>
                  <span className="badge badge-waiting_review mono">{item.source}</span>
                  <strong className="mono">{item.session}</strong>
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                    {umb && pr && (
                      <button type="button" className="btn" onClick={() => onJumpToPr(umb.key, pr.id)}>
                        Open {pr.label}
                      </button>
                    )}
                    {umb && !pr && (
                      <button type="button" className="btn" onClick={() => onJumpToUmbrella(umb.key)}>
                        Open {umb.shortName}
                      </button>
                    )}
                    <button type="button" className="btn" onClick={() => onDismiss(item.id)}>
                      Dismiss
                    </button>
                  </span>
                </div>
                <div className="pr-item-title">{item.summary}</div>
              </div>
            );
          })
        ) : (
          <div className="card">
            <div className="empty-state">No sessions currently waiting on you.</div>
          </div>
        )}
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
        {pr.readyToMerge && <span className="badge badge-ready">Ready to merge</span>}
        <span className={`badge badge-${pr.reviewStatus.primary}`}>
          {reviewBadgeLabel(pr.reviewStatus)}
        </span>
        {!pr.isDraft && pr.reviewStatus.primary === 'waiting_review' && pr.reviewThreadUrl && (
          <a
            className="badge badge-neutral mono"
            href={pr.reviewThreadUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title="Open Slack review thread"
          >
            Slack review ↗
          </a>
        )}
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
        {pr.ciState === 'FAILURE' && <span className="badge badge-marker-f">CI failing</span>}
        {!pr.convergence.converging && <span className="badge badge-warn">Not converging</span>}
        <span className="mono num" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>
          {pr.loc.toLocaleString('en-US')} LOC
        </span>
      </div>
      <div className="pr-item-title">{pr.title}</div>
      <div className="pr-item-meta">
        {pr.author && <span>@{pr.author}</span>}
        <span>Updated {formatHours(pr.waitingHours)} ago</span>
        {(pr.unresolvedThreads ?? 0) > 0 && (
          <span>{pr.unresolvedThreads} unresolved {pr.unresolvedThreads === 1 ? 'thread' : 'threads'}</span>
        )}
        {(pr.requestedReviewers?.length ?? 0) > 0 && (
          <span>Requested: {pr.requestedReviewers!.join(', ')}</span>
        )}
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
  onGoHome,
  onSelectPr,
  onSelectChain,
  onSelectWorkspace,
}: {
  umbrella: UmbrellaNode;
  activeFilters: Set<FilterId>;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onGoHome: () => void;
  onSelectPr: (id: string) => void;
  onSelectChain: (id: string) => void;
  onSelectWorkspace: (id: string) => void;
}) {
  const pct = umbrella.counts.totalPrs
    ? Math.round((umbrella.counts.mergedPrs / umbrella.counts.totalPrs) * 100)
    : 0;
  const openPrs = Object.values(umbrella.prs).filter((p) => matchesActiveFilters(p, activeFilters));

  return (
    <div>
      <section className="detail-header">
        <nav className="breadcrumb" aria-label="Breadcrumb">
          <button type="button" className="breadcrumb-btn" onClick={onGoHome}>
            All Umbrellas
          </button>
          <span className="breadcrumb-sep">/</span>
          <span className="breadcrumb-current">{umbrella.shortName}</span>
        </nav>
        <div className="detail-title-row">
          <span className="dot" style={{ background: umbrella.color }} />
          <h1>{umbrella.title}</h1>
          {!umbrella.isSynthetic && umbrella.url && (
            <a className="badge badge-neutral mono" href={umbrella.url} target="_blank" rel="noopener noreferrer">
              {umbrella.key} ↗
            </a>
          )}
        </div>
        <p className="detail-desc">{umbrella.description}</p>
        <div className="progress-strip num">
          {!umbrella.isSynthetic && (
            <>
              <span>
                Merged: <strong>{umbrella.counts.mergedPrs}</strong> / {umbrella.counts.totalPrs} ({pct}%)
              </span>
              <div className="progress-bar-bg">
                <div className="progress-bar-fill" style={{ width: `${pct}%` }} />
              </div>
            </>
          )}
          <span>Open: <strong>{umbrella.counts.openPrs}</strong></span>
          <span>Ready: <strong>{umbrella.counts.readyToMerge}</strong></span>
          <span>Changes req: <strong>{umbrella.counts.changesRequested}</strong></span>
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
                <div className="kv-label">Ready to Merge</div>
                <div className="kv-value">{umbrella.counts.readyToMerge}</div>
              </div>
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
                const chainPrs = chain.nodes.map((n) => umbrella.prs[n.prId]).filter(Boolean);
                const markers = computeMarkers(chainPrs);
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
                      {chain.issueKey && chain.issueUrl && (
                        <a
                          className="badge badge-neutral mono"
                          href={chain.issueUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {chain.issueKey} ↗
                        </a>
                      )}
                      <MarkerBadges {...markers} />
                    </div>
                    {chain.description && <div className="chain-desc">{chain.description}</div>}
                  </div>
                );
              })}
              {umbrella.chains.length === 0 && (
                <div className="empty-state">No multi-PR chains in this umbrella.</div>
              )}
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
                  <div>
                    <span>{chain.label}</span>
                    {chain.description && <div className="chain-desc">{chain.description}</div>}
                  </div>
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

          {(umbrella.workspaces ?? []).length > 0 && activeFilters.size === 0 && (
            <div className="card">
              <div className="card-title">
                <span>Workspaces without PRs</span>
                <span className="badge badge-no-pr num">{umbrella.workspaces.length}</span>
              </div>
              <div className="chain-steps">
                {umbrella.workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    type="button"
                    className="pr-card workspace-card"
                    onClick={() => onSelectWorkspace(ws.id)}
                  >
                    <div className="pr-card-top">
                      <span className="dot dot-workspace" />
                      <span className="mono">{ws.issueKey}</span>
                      <span className="badge badge-no-pr">No PR</span>
                      <span className="badge badge-neutral">{ws.issueState}</span>
                      <span className="badge badge-neutral mono">{ws.source}</span>
                    </div>
                    <div className="pr-card-title">{ws.issueTitle}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {openPrs.length === 0 && (umbrella.workspaces ?? []).length === 0 && (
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
  activeFilters,
  activeTab,
  setActiveTab,
  onGoHome,
  onGoUmbrella,
  onSelectPr,
}: {
  umbrella: UmbrellaNode;
  chain: DependencyChain;
  activeFilters: Set<FilterId>;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onGoHome: () => void;
  onGoUmbrella: () => void;
  onSelectPr: (id: string) => void;
}) {
  const prs = chain.nodes
    .map((n) => umbrella.prs[n.prId])
    .filter((p): p is PullRequestNode => Boolean(p) && matchesActiveFilters(p, activeFilters));
  return (
    <div>
      <section className="detail-header">
        <nav className="breadcrumb" aria-label="Breadcrumb">
          <button type="button" className="breadcrumb-btn" onClick={onGoHome}>
            All Umbrellas
          </button>
          <span className="breadcrumb-sep">/</span>
          <button type="button" className="breadcrumb-btn" onClick={onGoUmbrella}>
            {umbrella.shortName}
          </button>
          <span className="breadcrumb-sep">/</span>
          <span className="breadcrumb-current">{chain.label}</span>
        </nav>
        <div className="detail-title-row">
          <h1>{chain.label}</h1>
          {chain.issueKey && chain.issueUrl && (
            <a className="badge badge-neutral mono" href={chain.issueUrl} target="_blank" rel="noopener noreferrer">
              {chain.issueKey} ↗
            </a>
          )}
          {!umbrella.isSynthetic && umbrella.url && (
            <a className="badge badge-neutral mono" href={umbrella.url} target="_blank" rel="noopener noreferrer">
              {umbrella.key} ↗
            </a>
          )}
        </div>
        <p className="detail-desc">
          {chain.description ??
            'Ordered merge pipeline from root blocker to tail. Each PR waits on the previous PR in the chain.'}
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
              <div className="kv-label">Ready to Merge</div>
              <div className="kv-value">{prs.filter((p) => p.readyToMerge).length}</div>
            </div>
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
  onGoHome,
  onGoUmbrella,
  onGoChain,
  onSelectPr,
}: {
  umbrella: UmbrellaNode;
  pr: PullRequestNode;
  activeTab: string;
  setActiveTab: (t: string) => void;
  onGoHome: () => void;
  onGoUmbrella: () => void;
  onGoChain: (chainId: string) => void;
  onSelectPr: (id: string) => void;
}) {
  const parentChain = umbrella.chains.find((c) => c.nodes.some((n) => n.prId === pr.id));
  return (
    <div>
      <section className="detail-header">
        <nav className="breadcrumb" aria-label="Breadcrumb">
          <button type="button" className="breadcrumb-btn" onClick={onGoHome}>
            All Umbrellas
          </button>
          <span className="breadcrumb-sep">/</span>
          <button type="button" className="breadcrumb-btn" onClick={onGoUmbrella}>
            {umbrella.shortName}
          </button>
          {parentChain && (
            <>
              <span className="breadcrumb-sep">/</span>
              <button type="button" className="breadcrumb-btn" onClick={() => onGoChain(parentChain.id)}>
                {parentChain.label}
              </button>
            </>
          )}
          <span className="breadcrumb-sep">/</span>
          <span className="breadcrumb-current mono">{pr.label}</span>
        </nav>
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
          {pr.readyToMerge && <span className="badge badge-ready">Ready to merge</span>}
          <span className={`badge badge-${pr.reviewStatus.primary}`}>
            {reviewBadgeLabel(pr.reviewStatus)}
          </span>
          {!pr.isDraft && pr.reviewStatus.primary === 'waiting_review' && pr.reviewThreadUrl && (
            <a
              className="badge badge-neutral mono"
              href={pr.reviewThreadUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open Slack review thread"
            >
              Slack review ↗
            </a>
          )}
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
          {pr.ciState !== 'FAILURE' && pr.nonBlockingCiFailures && pr.nonBlockingCiFailures.length > 0 && (
            <span
              className="badge badge-neutral"
              title={`Non-blocking failed: ${pr.nonBlockingCiFailures.join(', ')}`}
            >
              {pr.nonBlockingCiFailures.length} non-blocking {pr.nonBlockingCiFailures.length === 1 ? 'check' : 'checks'} failed
            </span>
          )}
        </div>
        <div className="pr-item-meta" style={{ marginTop: 8 }}>
          {pr.author && <span>Author: <strong>@{pr.author}</strong></span>}
          <span className="mono">{pr.headBranch} → {pr.baseBranch}</span>
          <span>Age: {formatHours(pr.ageHours)}</span>
          <span>Last update: {formatHours(pr.waitingHours)} ago</span>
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
                <div className="kv-label">Unresolved Threads</div>
                <div className="kv-value">{pr.unresolvedThreads ?? 0}</div>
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
              <span>Requested reviewers: <strong>{pr.requestedReviewers?.join(', ') || 'None'}</strong></span>
              <span>Human approvers: <strong>{pr.reviewStatus.humanApprovers.join(', ') || 'None'}</strong></span>
              <span>Bot approvers: <strong>{pr.reviewStatus.botApprovers.join(', ') || 'None'}</strong></span>
              <span>Human changes requested: <strong>{pr.reviewStatus.humanRequesters.join(', ') || 'None'}</strong></span>
              <span>Bot changes requested: <strong>{pr.reviewStatus.botRequesters.join(', ') || 'None'}</strong></span>
              {pr.reviewThreadUrl && (
                <span>
                  Review thread:{' '}
                  <a
                    className="badge badge-waiting_review mono"
                    href={pr.reviewThreadUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Open Slack review thread"
                  >
                    Open Slack review thread ↗
                  </a>
                </span>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-title">Convergence Signals</div>
            {pr.convergence.converging ? (
              <div className="empty-state">Converging normally — no churn, size, or staleness flags.</div>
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
            <div className="card-title">Blocked By ({pr.blockedByPrIds.length})</div>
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
              <div className="empty-state">Root PR — not blocked by any open upstream PR.</div>
            )}
          </div>

          <div className="card">
            <div className="card-title">Blocking Downstream ({pr.blocksPrIds.length})</div>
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

function WorkspaceDetail({
  umbrella,
  workspace,
  onGoHome,
  onGoUmbrella,
}: {
  umbrella: UmbrellaNode;
  workspace: WorkspaceLeaf;
  onGoHome: () => void;
  onGoUmbrella: () => void;
}) {
  return (
    <div>
      <section className="detail-header">
        <div className="breadcrumbs">
          <button type="button" className="breadcrumb-link" onClick={onGoHome}>
            All umbrellas
          </button>
          <span className="breadcrumb-sep">/</span>
          <button type="button" className="breadcrumb-link" onClick={onGoUmbrella}>
            {umbrella.shortName}
          </button>
          <span className="breadcrumb-sep">/</span>
          <span className="mono">{workspace.issueKey}</span>
        </div>
        <div className="detail-title-row">
          <h2 className="detail-title">{workspace.issueTitle}</h2>
          <span className="badge badge-no-pr">No PR</span>
          <span className="badge badge-neutral">{workspace.issueState}</span>
          {workspace.issueUrl ? (
            <a
              className="badge badge-neutral mono"
              href={workspace.issueUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {workspace.issueKey} ↗
            </a>
          ) : (
            <span className="badge badge-neutral mono">{workspace.issueKey}</span>
          )}
        </div>
        <p className="detail-subtitle">
          Active local workspace linked to {workspace.issueKey} under {umbrella.key}. No pull request is associated with this issue.
        </p>
      </section>

      <div className="card">
        <div className="card-title">
          <span>Workspace details</span>
          <span className="badge badge-neutral mono">{workspace.source}</span>
        </div>
        <div className="pr-card-meta" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
          <span>
            Workspace: <strong className="mono">{workspace.title}</strong>
          </span>
          <span>
            Reference: <strong className="mono">{workspace.id}</strong>
          </span>
          {workspace.cwd && (
            <span>
              Directory: <strong className="mono">{workspace.cwd}</strong>
            </span>
          )}
          <span>
            Tracker status: <strong>{workspace.issueState}</strong>
          </span>
        </div>
      </div>
    </div>
  );
}

