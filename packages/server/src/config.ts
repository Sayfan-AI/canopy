import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

  const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as CanopyConfig;
  return { configPath: candidate, config: parsed };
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
