# Canopy

![Canopy — Tree Canopy, Umbrellas, Chains, and PRs](docs/assets/canopy-hero.png)

A single pane of glass for the software factory in the era of agents, built for managing lots of parallel projects, **umbrellas**, **dependent PR chains**, **review blockers**, and **convergence health** in real time.

Yes, we intentionally mix our metaphors. The natural, consistent tree metaphor would've been canopy, branches, and leaves — which would've been far too tidy. Instead, we deliberately prefer mixing things up with a **tree canopy**, **umbrellas** hanging underneath it, and **chains** hanging down from each umbrella, where each link in a chain is a PR. Tree canopies, umbrellas, and chains don't ordinarily belong in the same sentence, and combining them is a funny, intentional way to picture the whole work graph at a glance.

Canopy doesn't store history and doesn't mutate your repos or issue tracker. It keeps the current normalized work graph in memory (with a swappable `StateStore` interface for Redis), updates incrementally from webhooks, and pushes live diffs to a responsive web UI over Server-Sent Events (SSE) and to agents via filtered outbound webhooks.

For the full mental model, hybrid chains, marker roll-ups, and agent webhook architecture, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Demo

https://github.com/user-attachments/assets/e0f55bcb-5b6f-4f56-ae1f-87c11ed5b27b

## Key Concepts

- **Hybrid Umbrella -> Chain -> PR hierarchy**: Supports both 3-level issue hierarchies (Umbrella -> Chain issue -> PR sub-issues) and flat 2-level umbrellas where chains are inferred deterministically from `blocks`/`blockedBy` relations and stacked GitHub base branches. Open PRs without an umbrella group under a synthetic **Ad-hoc PRs** umbrella.
- **Orthogonal filter axes**: Review (`Ready to merge`, `Changes requested`, `Approved`, `Waiting for review`, `Draft`), Dependencies (`Blocking downstream PRs (B)`, `Blocked by upstream PR`), and Health (`Not converging (NC)`, `CI failing (F)`). Any `CHANGES_REQUESTED` overrides approval.
- **Collapsed marker roll-up**: Collapsed chains and umbrellas display the union of `B`, `F`, and `NC` markers from their members.
- **Workspace ergonomics**: Light/dark themes, starring (`★`) for umbrellas/chains/PRs with a `Starred` toggle, and drag-and-drop reordering persisted in `localStorage`.
- **Pluggable adapters**: Clean `IssueTrackerAdapter` (`Linear`, `Demo`) and `CodeHostAdapter` (`GitHub`, `Demo`) interfaces.

## Quick Start (Demo Mode)

```bash
npm install
npm run dev:demo
```

Open `http://localhost:5173` (API and webhooks listen on `http://localhost:8787`). Without a config file, `npm run dev` and `npm start` boot in `demo` mode automatically. Once you have a live `~/.config/canopy/config.json`, you can still force demo mode for a single run without touching your config:

```bash
npm start                      # live mode on http://127.0.0.1:8787 (serves API + built UI)
npm start -- --demo            # built single-process server in demo mode on port 8787
PORT=8788 npm start -- --demo  # run demo side-by-side with live on port 8788
npm run dev:demo               # dev mode (server on 8787 + Vite on 5173) in demo mode
```

## Live Configuration (`~/.config/canopy/config.json`)

Copy `canopy.config.example.json` to `~/.config/canopy/config.json` (or pass `--config <path>` / `CANOPY_CONFIG=<path>`):

```bash
mkdir -p ~/.config/canopy
cp canopy.config.example.json ~/.config/canopy/config.json
```

### Connecting GitHub

Canopy reads `GITHUB_TOKEN` or `GH_TOKEN`, or falls back automatically to `gh auth token --user <github.user>` using your local `gh` CLI login.

### Connecting Linear (Recommended: Direct API)

1. In Linear, open **Settings -> Security & access -> Personal API keys**, create a read-only personal API key (e.g. `canopy-local`), and copy it.
2. Store the key in `~/.config/canopy/.env` (never in `config.json` or inside a Git repo) and restrict permissions:

```bash
chmod 700 ~/.config/canopy
printf 'LINEAR_API_KEY=lin_api_your_key_here\n' > ~/.config/canopy/.env
chmod 600 ~/.config/canopy/.env
```

3. Set `linear.team`, `linear.project`, and optionally `linear.umbrellaKeys` in `~/.config/canopy/config.json` (with `"mode": "api"`, which is the default) and restart Canopy. Without a Linear key, Canopy still runs in GitHub-only mode and groups open PRs under **Ad-hoc PRs**.

### Optional: Deterministic Linear MCP Mode

Canopy can also fetch Linear issues deterministically via a Streamable HTTP MCP server (no LLM required):

- Set `"mode": "mcp"` under `linear` in `~/.config/canopy/config.json`, and optionally set `linear.mcpUrl` (defaults to `https://mcp.linear.app/mcp`).
- If the MCP server requires Bearer/OAuth authentication, set `LINEAR_MCP_TOKEN` in `~/.config/canopy/.env` (`chmod 600`). A trusted local MCP proxy on `127.0.0.1` can be used without client auth.

Webhook endpoints (optional `GITHUB_WEBHOOK_SECRET` and `LINEAR_WEBHOOK_SECRET` for HMAC verification):

- `POST /api/webhooks/github` (`pull_request`, `pull_request_review`, `check_suite`)
- `POST /api/webhooks/linear` (`Issue`, `IssueRelation`)

## Agent APIs & Outbound Webhooks

- `PUT /api/chains/:id/meta` (`{ title?, description? }`): let supervisor agents attach human-readable titles and short descriptions to chains.
- `DELETE /api/chains/:id/meta`: remove a chain annotation.
- `POST /api/attention` (`{ id, source, session, summary, umbrellaKey?, prId? }`): report an agent session (such as a `cmux` workspace) waiting on human input. Surfaces in the topbar `Waiting on you (N)` pill and dedicated view.
- `DELETE /api/attention/:id`: dismiss a resolved attention item.
- `GET /api/events/recent`: inspect the last 50 deterministic state-transition events (`pr.ready_to_merge`, `pr.changes_requested`, `pr.ci_failed`, `pr.not_converging`, `pr.merged_or_closed`, `attention.added`).
- `GET / POST / DELETE /api/webhooks/outbound` (or `outboundWebhooks` in `~/.config/canopy/config.json`): register agent webhook endpoints to be woken up in real time on filtered state transitions, with optional `X-Canopy-Signature-256` HMAC signing.

## Scripts

- `npm run dev` — Run backend (watch) + responsive Vite frontend concurrently
- `npm test` — Run unit and API tests (`packages/core` and `packages/server`)
- `npm run build` — Build all workspaces (`core`, `server`, `web`)
