import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RawWorkspace, WorkspaceAdapter } from '@canopy/core';

const execFileAsync = promisify(execFile);

const ISSUE_KEY_RE = /\b([A-Za-z][A-Za-z0-9]+-\d+)\b/;

export function extractIssueKeyFromWorkspace(title?: string, cwd?: string): string | undefined {
  for (const candidate of [title, cwd]) {
    if (!candidate) continue;
    const match = candidate.match(ISSUE_KEY_RE);
    if (match) return match[1].toUpperCase();
  }
  return undefined;
}

export class CmuxWorkspaceAdapter implements WorkspaceAdapter {
  readonly name = 'cmux';

  async fetchWorkspaces(): Promise<RawWorkspace[]> {
    try {
      const { stdout } = await execFileAsync('cmux', ['workspace', 'list', '--json'], {
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (!stdout.trim()) return [];
      const parsed = JSON.parse(stdout) as unknown;
      const list: Array<Record<string, unknown>> = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as Record<string, unknown>)?.workspaces)
          ? ((parsed as Record<string, unknown>).workspaces as Array<Record<string, unknown>>)
          : [];

      const out: RawWorkspace[] = [];
      for (const item of list) {
        const id = String(item.ref ?? item.id ?? '').trim();
        const title = String(item.title ?? '').trim();
        const cwd = typeof item.cwd === 'string'
          ? item.cwd
          : typeof item.current_directory === 'string'
            ? item.current_directory
            : undefined;
        if (!id) continue;
        const issueKey = extractIssueKeyFromWorkspace(title, cwd);
        if (!issueKey) continue;
        out.push({
          id,
          title: title || issueKey,
          issueKey,
          cwd,
          source: 'cmux',
        });
      }
      return out;
    } catch {
      return [];
    }
  }
}
