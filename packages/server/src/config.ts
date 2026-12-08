import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { ReviewPolicy } from '@canopy/core';
import type { OutboundWebhookConfig } from './outbound.js';

export interface CanopyRepoConfig {
  /** GitHub "owner/name", e.g. "starworks/warp-drive". */
  repo: string;
  /** Short badge label, e.g. "Warp". */
  label?: string;
}

export interface CanopyConfig {
  mode?: 'live' | 'demo';
  github?: {
    /** Optional gh CLI user account name for `gh auth token --user <user>`. */
    user?: string;
    /** Filter PRs by author login (optional; omit to include all authors in the configured repos). */
    author?: string;
    repos: Array<string | CanopyRepoConfig>;
  };
  linear?: {
    /** Linear transport mode: "api" (GraphQL + LINEAR_API_KEY) or "mcp" (Streamable HTTP MCP client). */
    mode?: 'api' | 'mcp';
    /** Streamable HTTP MCP endpoint URL when mode is "mcp" (defaults to https://mcp.linear.app/mcp). */
    mcpUrl?: string;
    /** Optional MCP tool name for listing issues (defaults to "list_issues"). */
    mcpToolName?: string;
    /** Optional extra HTTP headers for MCP requests (avoid placing secrets here; prefer LINEAR_MCP_TOKEN in .env). */
    mcpHeaders?: Record<string, string>;
    team?: string;
    project?: string;
    /** Explicit umbrella issue keys (e.g. ["FTL-100", "AST-200"]). If omitted, discovers top-level issues with sub-issues. */
    umbrellaKeys?: string[];
  };
  policy?: Partial<ReviewPolicy>;
  slack?: {
    /** Slack review channel ID (e.g. "C0123456789"). */
    channelId?: string;
    /** Slack workspace base URL (e.g. "https://acme.slack.com"). */
    workspaceUrl?: string;
    /** Maximum recent review-channel messages to scan (default 200). */
    lookbackLimit?: number;
    /** Optional local JSON cache file mapping "owner/repo#number" -> review thread URL. */
    cachePath?: string;
  };
  reconcileIntervalSeconds?: number;
  outboundWebhooks?: OutboundWebhookConfig[];
}

export interface LoadedConfig {
  configPath?: string;
  config: CanopyConfig;
}

export function defaultConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, 'canopy');
  return join(homedir(), '.config', 'canopy');
}

function loadDotEnvIfPresent(envPath: string): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function loadCanopyConfig(argv: string[] = process.argv): LoadedConfig {
  const demoEnv = process.env.CANOPY_DEMO?.toLowerCase();
  if (argv.includes('--demo') || demoEnv === '1' || demoEnv === 'true') {
    return { config: { mode: 'demo' } };
  }

  let explicitPath = process.env.CANOPY_CONFIG;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      explicitPath = argv[i + 1];
      break;
    }
  }

  const candidate = explicitPath ? resolve(explicitPath) : join(defaultConfigDir(), 'config.json');
  const envDir = explicitPath ? dirname(candidate) : defaultConfigDir();
  loadDotEnvIfPresent(join(envDir, '.env'));

  if (!existsSync(candidate)) {
    return { config: { mode: 'demo' } };
  }

  const parsed = readCanopyConfigFile(candidate);
  return { configPath: candidate, config: parsed };
}

export function readCanopyConfigFile(configPath: string): CanopyConfig {
  const raw = readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Config root must be a JSON object');
  }
  const cfg = parsed as CanopyConfig;
  if (cfg.github !== undefined && (!cfg.github || typeof cfg.github !== 'object' || !Array.isArray(cfg.github.repos))) {
    throw new Error('config.github.repos must be an array');
  }
  if (cfg.linear?.umbrellaKeys !== undefined && !Array.isArray(cfg.linear.umbrellaKeys)) {
    throw new Error('config.linear.umbrellaKeys must be an array');
  }
  return cfg;
}

export function watchCanopyConfig(
  configPath: string,
  onReload: (config: CanopyConfig) => Promise<void> | void,
  opts?: { debounceMs?: number; onError?: (err: unknown) => void },
): { close(): void } {
  const targetDir = dirname(configPath);
  const targetName = basename(configPath);
  const debounceMs = opts?.debounceMs ?? 300;
  let lastRaw = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let pending = false;

  const runReload = async () => {
    if (inFlight) {
      pending = true;
      return;
    }
    inFlight = true;
    try {
      if (!existsSync(configPath)) return;
      const raw = readFileSync(configPath, 'utf8');
      if (raw === lastRaw) return;
      const parsed = readCanopyConfigFile(configPath);
      await onReload(parsed);
      lastRaw = raw;
    } catch (err) {
      if (opts?.onError) {
        opts.onError(err);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`Canopy config reload skipped (keeping last valid config): ${msg}`);
      }
    } finally {
      inFlight = false;
      if (pending) {
        pending = false;
        void runReload();
      }
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void runReload();
    }, debounceMs);
    timer.unref?.();
  };

  const watcher = watch(targetDir, (_eventType, filename) => {
    if (filename && filename.toString() !== targetName) return;
    schedule();
  });
  watcher.unref?.();

  return {
    close() {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}

export function resolveGitHubToken(githubUser?: string): string | undefined {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN && !githubUser) return process.env.GH_TOKEN;
  try {
    const args = githubUser ? ['auth', 'token', '--user', githubUser] : ['auth', 'token'];
    const token = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (token) return token;
  } catch {
    // gh CLI unavailable or user not logged in
  }
  return process.env.GH_TOKEN;
}
