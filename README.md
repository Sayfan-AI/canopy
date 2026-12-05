# Canopy

Real-time, read-only tracker for engineering **umbrellas**, **dependent PR chains**, **review blockers**, and **convergence health**.

Canopy does not store history and does not mutate your repos or issue tracker. It keeps the current normalized work graph in memory (with a swappable `StateStore` interface for Redis), updates incrementally from webhooks, and pushes live diffs to a responsive web UI over Server-Sent Events (SSE).

## Key Concepts

- **Umbrella -> Chain -> PR hierarchy**: Drill down from top-level tracking epics into ordered dependency chains (built deterministically from issue-tracker `blocks`/`blockedBy` relations and stacked GitHub base branches) and individual PRs.
- **Explicit review precedence**: Any `CHANGES_REQUESTED` overrides approval.
  - **Blocked by human**, **Blocked by bot**, and combined **Blocked** (human or bot).
  - **Approved (human)**, **Approved (bot)**, and combined **Approved** (only when not blocked).
  - **Waiting review** and **Draft**.
- **Convergence signals**: Deterministic flags for PRs that are not converging (high review-round count, oversized diff, merge conflicts, stale updates, or post-human-approval bot churn).
- **Noise reduction**: Merged PRs are demoted to a compact progress bar per umbrella; inactive/parked umbrellas can be hidden with one toggle.
- **Pluggable adapters**: Clean `IssueTrackerAdapter` (`Linear`, `GitHub Issues`, `None`, `Demo`) and `CodeHostAdapter` (`GitHub`, `Demo`) interfaces.

## Quick Start (Demo Mode)

```bash
npm install
npm run dev
```

Open `http://localhost:5173` (API and webhooks listen on `http://localhost:8787`). Without tokens configured, Canopy boots with a realistic multi-umbrella demo graph so you can explore chains, filters, and SSE refresh immediately.

## Live Configuration

Copy `canopy.config.example.json` to `canopy.config.local.json`, set `GITHUB_TOKEN` (and `LINEAR_API_KEY` if using the Linear adapter), and point your GitHub/Linear webhooks at:

- `POST /api/webhooks/github` (`pull_request`, `pull_request_review`, `check_suite`)
- `POST /api/webhooks/linear` (`Issue`, `IssueRelation`)

Optional `GITHUB_WEBHOOK_SECRET` and `LINEAR_WEBHOOK_SECRET` enable HMAC signature verification.

## Scripts

- `npm run dev` — Run backend (watch) + responsive Vite frontend concurrently
- `npm test` — Run unit and API tests (`packages/core` and `packages/server`)
- `npm run build` — Build all workspaces (`core`, `server`, `web`)
