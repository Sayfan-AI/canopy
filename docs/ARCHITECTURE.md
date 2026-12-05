# Canopy Architecture & Mental Model

Canopy is a real-time, read-only tracker and event bus for engineering **umbrellas**, **dependent PR chains**, **review blockers**, and **convergence health**.

This document explains why Canopy exists, how its current implementation works end to end, and where implemented behavior ends and future vision begins.

---

## 1. Why Canopy Exists

Modern engineering workflows — especially when supervising multiple parallel coding agents alongside human reviewers — rarely consist of isolated pull requests. A single initiative often spans 10 to 30 PRs across multiple repositories, stacked in dependency order, with human reviewers, automated review bots, and CI checks moving at different speeds.

GitHub's pull request list and Linear's issue list each show only half the picture:

- GitHub doesn't know which PRs belong to the same multi-week umbrella or which issue-level `blocks` relations dictate merge order across repositories.
- Issue trackers don't show real-time PR review precedence (human vs bot approvals, `CHANGES_REQUESTED` overrides), CI failures, diff bloat, or review-round churn.
- Neither tool provides a clean, deterministic event stream that supervisor agents can subscribe to without duplicating polling and graph construction.

Canopy solves this by keeping a single, deterministic, read-only work graph in memory, streaming live snapshots to a human UI over Server-Sent Events (SSE), and dispatching filtered state-transition webhooks to supervisor agents.

---

## 2. Core Principles (Implemented)

- **Strictly read-only**: Canopy never mutates repositories, merges PRs, comments on reviews, or edits issue tracker state. Humans and external agents own all actions.
- **100% deterministic**: Every review state, dependency edge, convergence flag, and transition event is computed deterministically from GitHub and Linear data. Zero AI calls are required for Canopy to operate.
- **No history database**: Git and the issue tracker already hold durable history. Canopy stores only the current normalized snapshot in memory behind a swappable `StateStore` interface (`InMemoryStateStore` today; Redis-ready by interface).
- **Webhooks first, reconciliation as safety net**: Inbound webhooks update the in-memory graph incrementally; a slow periodic full sync (default every 15 minutes) self-heals missed events.
- **Optional agent embellishments**: Agents can enrich inferred chains with titles/descriptions and report sessions waiting on human input, but Canopy works cleanly even if no agent ever calls those APIs.

---

## 3. Data Model & Hierarchy (Implemented)

Canopy organizes open work into a three-level tree, plus a synthetic bucket for unattached PRs:

```text
PortfolioSnapshot
  ├── Umbrellas (top-level initiatives)
  │     ├── Chains (ordered merge pipelines of 2+ dependent PRs)
  │     │     └── PRs (topologically ordered from root blocker to tail)
  │     └── Standalone PRs (open PRs under the umbrella with no open PR dependencies)
  ├── Ad-hoc PRs (synthetic umbrella for open PRs without a tracked umbrella)
  └── Attention Items (agent sessions currently waiting on a human decision)
```

### Hybrid Chains (2-Level and 3-Level Support)

Teams organize issue trackers in two common shapes, and `packages/core/src/graph.ts` supports both simultaneously:

1. **3-level issue hierarchy (Grandparent -> Parent -> Child)**: An umbrella issue owns middle-level "chain" issues, each of which owns leaf PR sub-issues. Canopy groups those leaf PRs into a named chain backed by the middle issue's title, description, and clickable issue link.
2. **Flat 2-level hierarchy (Umbrella -> PR sub-issues)**: When no middle-level chain issue exists, Canopy infers dependency chains deterministically from two signals:
   - Issue-tracker `blocks` / `blockedBy` relations between open PRs.
   - Stacked GitHub base branches (`prB.baseBranch === prA.headBranch` within the same repository).

Within every chain, PRs are ordered topologically from the root blocker (first to merge) down to the tail.

### Synthetic Ad-hoc PRs Umbrella

Any open PR that doesn't map to a tracked umbrella issue is grouped automatically under a synthetic **Ad-hoc PRs** umbrella (`isSynthetic: true`). It has no external issue link and renders collapsed by default so standalone maintenance PRs stay visible without cluttering active initiatives.

---

## 4. Orthogonal State Axes & Markers (Implemented)

Canopy separates **review status**, **PR dependencies**, and **convergence health** into three orthogonal axes so "blocked" is never ambiguous:

### Review Status (PR-only)

Review status is strictly a property of individual PRs, never of chains or umbrellas. Precedence rules in `packages/core/src/review.ts`:

1. **Draft**: PR is marked draft.
2. **Changes requested (`human` or `bot`)**: Any active `CHANGES_REQUESTED` review overrides every approval. Human `CHANGES_REQUESTED` takes precedence over bot `CHANGES_REQUESTED`.
3. **Approved (`human`, `human+bot`, or `bot`)**: Only when no active `CHANGES_REQUESTED` exists. Bot identity is detected deterministically from GitHub's `author.__typename === 'Bot'` (or webhook `user.type === 'Bot'`) plus the configurable `policy.botLogins` list.
4. **Waiting review**: Open, non-draft PR with no approvals and no changes requested.

A PR is marked **Ready to merge** (`readyToMerge: true`) when it is not a draft, has human approval, has no active `CHANGES_REQUESTED`, is not blocked by an open upstream PR, has `ciState === 'SUCCESS'`, and is `mergeable !== 'CONFLICTING'`.

### Dependency Axis

- **Blocking downstream (`B`)**: This PR blocks at least one other open PR (via issue relations or stacked branches).
- **Blocked by upstream PR**: This PR is waiting on an open upstream PR to merge first.

### Health & Convergence Axis

- **CI failing (`F`)**: `statusCheckRollup.state` is `FAILURE` or `ERROR`.
- **Not converging (`NC`)**: Deterministic flags in `packages/core/src/convergence.ts` fire when any of the following hold (all thresholds configurable under `policy` in `config.json`):
  - `reviewRounds >= maxReviewRounds` (default `4`)
  - `additions + deletions > maxLoc` (default `2,500`)
  - `waitingHours >= staleHours` (default `24h`) while waiting for review or changes requested
  - Post-human-approval bot churn (a human approved the PR, and a bot subsequently requested changes)

Merge conflicts are intentionally excluded from `NC`: conflicts are routine transient work during rebasing, whereas `B`, `F`, and `NC` highlight non-transient stuck states.

### Marker Roll-Up

When a chain is collapsed in the sidebar, it displays the union of `B`, `F`, and `NC` markers across its member PRs. When an umbrella is collapsed (or shown in the Home overview), it displays the union of `B`, `F`, and `NC` across all its open PRs. That lets you spot stuck work across an entire portfolio at a glance.

---

## 5. System Architecture (Implemented)

Canopy is a TypeScript monorepo with three workspaces:

- `packages/core`: Pure deterministic domain engine — types, review-precedence classifier, convergence detector, hybrid dependency-graph builder (`buildPortfolioSnapshot`), snapshot transition differ (`diffSnapshots`), `StateStore` interface, and sci-fi demo data. Zero HTTP or UI dependencies.
- `packages/server`: Node.js + Hono server (`PORT=8787`, `HOST=127.0.0.1` by default) hosting:
  - Live adapters: `GitHubCodeHostAdapter` (GitHub GraphQL API) and `LinearTrackerAdapter` (Linear GraphQL API), plus `Demo` adapters when no config file is present.
  - XDG config loader (`~/.config/canopy/config.json`, or `--config` / `CANOPY_CONFIG`), optional `~/.config/canopy/.env`, and automatic `gh auth token --user <user>` fallback for GitHub credentials.
  - Inbound webhooks: `POST /api/webhooks/github` and `POST /api/webhooks/linear` (with optional HMAC verification).
  - Live SSE stream: `GET /api/events` pushes both `event: snapshot` (full normalized graph) and `event: transition` (state-change batches).
  - Agent APIs: chain metadata annotations (`PUT / DELETE /api/chains/:id/meta`), human-attention queue (`GET / POST / DELETE /api/attention`), recent transition log (`GET /api/events/recent`), and outbound webhook subscriptions (`GET / POST / DELETE /api/webhooks/outbound`).
- `packages/web`: React + Vite single-page app served statically by `@canopy/server` in production (or via Vite dev proxy in `npm run dev`). Features light/dark themes, configurable UI scale (`120%` default with `A-`/`A+`), Home portfolio overview, clickable breadcrumbs synced with sidebar auto-expansion, scoped grouped filters, starring (`★`), drag-and-drop ordering persisted in `localStorage`, and the topbar **Waiting on you** view.

---

## 6. Agent Integration & Outbound Webhooks (Implemented)

Canopy acts as a shared nervous system for both humans and autonomous supervisor agents:

1. **Snapshot reads**: Any agent can fetch `GET /api/snapshot` to inspect the full normalized portfolio in one fast local HTTP call.
2. **Real-time SSE**: Long-running local daemons can subscribe to `GET /api/events` to receive `snapshot` and `transition` frames immediately.
3. **Filtered outbound webhooks**: Event-driven agents that sleep between turns can subscribe via `outboundWebhooks` in `~/.config/canopy/config.json` or `POST /api/webhooks/outbound`. On every state update, `diffSnapshots(prev, next)` emits events only when a real transition occurs (never on initial startup or unchanged syncs):
   - `pr.ready_to_merge`
   - `pr.changes_requested`
   - `pr.ci_failed`
   - `pr.not_converging`
   - `pr.merged_or_closed`
   - `attention.added`

   Each webhook target filters by event type, supports custom headers, and optionally signs payloads with `X-Canopy-Signature-256: sha256=<hex>`.
4. **Feedback loop**: Agents can annotate chains (`PUT /api/chains/:id/meta`) and surface blocked workspaces (`POST /api/attention`), which immediately appear in the human UI over SSE.

---

## 7. Future Vision (Not Yet Implemented)

The items below represent intended directions rather than current code:

- **Redis `StateStore` implementation**: The `StateStore` interface is already async and swappable, so adding a Redis-backed implementation for multi-instance deployments requires no core graph changes.
- **Additional tracker and code-host adapters**: GitHub Issues, Jira, and GitLab adapters implementing `IssueTrackerAdapter` and `CodeHostAdapter`.
- **Webhook delivery retries & dead-letter visibility**: Currently outbound webhooks are best-effort with a 5-second timeout and console warning on failure; future versions may add bounded exponential backoff and delivery status inspection.
- **Multi-user / hosted authentication**: Canopy is currently designed for single-operator local use (`127.0.0.1:8787`); team-hosted deployments would add auth middleware in front of the Hono app.
