import type { IssueTrackerAdapter, RawIssue, RawUmbrella, UmbrellaStatus } from '@canopy/core';

export const DEFAULT_LINEAR_MCP_URL = 'https://mcp.linear.app/mcp';

export interface LinearMcpAdapterOptions {
  /** Streamable HTTP MCP endpoint URL (defaults to https://mcp.linear.app/mcp). */
  mcpUrl?: string;
  /** Optional Bearer token (e.g. from LINEAR_MCP_TOKEN env var). */
  token?: string;
  /** Optional extra HTTP headers sent on every MCP request. */
  headers?: Record<string, string>;
  /** MCP tool name to fetch issues (defaults to "list_issues"). */
  toolName?: string;
  team?: string;
  project?: string;
  umbrellaKeys?: string[];
}

const LINEAR_PALETTE = ['#1B707B', '#2F7A52', '#C0392B', '#B86A14', '#6D4AFF', '#0E7490'];

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

function mapUmbrellaStatus(stateType: string | undefined, stateName: string | undefined): UmbrellaStatus {
  const lower = (stateName ?? '').toLowerCase();
  if (stateType === 'completed' || stateType === 'canceled') return 'done';
  if (lower.includes('done') || lower.includes('complete') || lower.includes('cancel')) return 'done';
  if (lower.includes('park') || lower.includes('defer') || stateType === 'backlog' || lower === 'backlog') {
    return 'parked';
  }
  return 'active';
}

function parseSseJsonRpc(raw: string): JsonRpcResponse {
  const events = raw.split(/\r?\n\r?\n/);
  let lastParsed: JsonRpcResponse | undefined;
  for (const ev of events) {
    const dataLines = ev
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n');
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
        lastParsed = parsed;
      }
    } catch {
      // ignore non-JSON SSE keepalives/comments
    }
  }
  if (!lastParsed) {
    throw new Error('Linear MCP SSE response did not contain a JSON-RPC result.');
  }
  return lastParsed;
}

function extractIssuesArray(toolResult: any): any[] {
  if (!toolResult) return [];
  if (Array.isArray(toolResult)) return toolResult;

  if (toolResult.structuredContent) {
    const sc = toolResult.structuredContent;
    if (Array.isArray(sc)) return sc;
    if (Array.isArray(sc.issues)) return sc.issues;
    if (Array.isArray(sc.nodes)) return sc.nodes;
  }

  if (Array.isArray(toolResult.issues)) return toolResult.issues;
  if (Array.isArray(toolResult.nodes)) return toolResult.nodes;

  if (Array.isArray(toolResult.content)) {
    for (const block of toolResult.content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        const trimmed = block.text.trim();
        if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return parsed;
          if (Array.isArray(parsed?.issues)) return parsed.issues;
          if (Array.isArray(parsed?.nodes)) return parsed.nodes;
        } catch {
          // ignore non-JSON text blocks
        }
      }
    }
  }

  return [];
}

function getIdentifier(node: any): string | undefined {
  const raw = node?.identifier ?? node?.key;
  return raw ? String(raw).toUpperCase() : undefined;
}

function getParentIdentifier(node: any, byUuid: Map<string, string>): string | undefined {
  if (node?.parent?.identifier) return String(node.parent.identifier).toUpperCase();
  if (typeof node?.parentIdentifier === 'string') return node.parentIdentifier.toUpperCase();
  if (typeof node?.parentKey === 'string') return node.parentKey.toUpperCase();
  if (typeof node?.parentId === 'string') {
    const mapped = byUuid.get(node.parentId);
    if (mapped) return mapped;
    if (/^[A-Z]+-\d+$/i.test(node.parentId)) return node.parentId.toUpperCase();
  }
  return undefined;
}

function getStateInfo(node: any): { name: string; type?: string } {
  if (node?.state && typeof node.state === 'object') {
    return {
      name: String(node.state.name ?? 'Open'),
      type: node.state.type ? String(node.state.type) : undefined,
    };
  }
  if (typeof node?.status === 'string') return { name: node.status };
  if (typeof node?.state === 'string') return { name: node.state };
  return { name: 'Open' };
}

export class LinearMcpTrackerAdapter implements IssueTrackerAdapter {
  readonly name: string;
  private readonly mcpUrl: string;
  private readonly token?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly toolName: string;
  private readonly team?: string;
  private readonly project?: string;
  private readonly umbrellaKeys?: Set<string>;
  private sessionId?: string;
  private rpcId = 1;

  constructor(opts: LinearMcpAdapterOptions = {}) {
    this.mcpUrl = opts.mcpUrl || DEFAULT_LINEAR_MCP_URL;
    this.token = opts.token;
    this.extraHeaders = opts.headers ?? {};
    this.toolName = opts.toolName || 'list_issues';
    this.team = opts.team;
    this.project = opts.project;
    this.umbrellaKeys = opts.umbrellaKeys?.length
      ? new Set(opts.umbrellaKeys.map((k) => k.toUpperCase()))
      : undefined;
    this.name = `Linear MCP (${this.mcpUrl})`;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.extraHeaders,
    };
    if (this.token && !headers.authorization && !headers.Authorization) {
      headers.authorization = this.token.startsWith('Bearer ') ? this.token : `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    return headers;
  }

  private async postRpc(body: Record<string, unknown>, expectResponse = true): Promise<JsonRpcResponse | undefined> {
    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
    });

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Linear MCP server at ${this.mcpUrl} rejected authentication (HTTP ${res.status}). ` +
          'Set LINEAR_MCP_TOKEN (Bearer/OAuth token) in ~/.config/canopy/.env or point linear.mcpUrl at a local authenticated MCP proxy.',
      );
    }
    if (!res.ok) {
      throw new Error(`Linear MCP HTTP error (${res.status}) from ${this.mcpUrl}`);
    }
    if (!expectResponse || res.status === 202 || res.status === 204) {
      return undefined;
    }

    const contentType = res.headers.get('content-type') ?? '';
    const text = await res.text();
    if (!text.trim()) return undefined;

    const parsed = contentType.includes('text/event-stream')
      ? parseSseJsonRpc(text)
      : (JSON.parse(text) as JsonRpcResponse);

    if (parsed.error) {
      throw new Error(`Linear MCP JSON-RPC error (${parsed.error.code}): ${parsed.error.message}`);
    }
    return parsed;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.sessionId) return;
    await this.postRpc({
      jsonrpc: '2.0',
      id: this.rpcId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'canopy', version: '1.4.0' },
      },
    });
    await this.postRpc(
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      },
      false,
    );
  }

  async fetchUmbrellasAndIssues(): Promise<{ umbrellas: RawUmbrella[]; issues: RawIssue[] }> {
    await this.ensureInitialized();

    const args: Record<string, unknown> = { limit: 250 };
    if (this.team) args.team = this.team;
    if (this.project) args.project = this.project;

    let rpcRes: JsonRpcResponse | undefined;
    try {
      rpcRes = await this.postRpc({
        jsonrpc: '2.0',
        id: this.rpcId++,
        method: 'tools/call',
        params: { name: this.toolName, arguments: args },
      });
    } catch (err) {
      // Session expired: re-initialize once and retry
      if (this.sessionId && String(err).includes('HTTP error (404)')) {
        this.sessionId = undefined;
        await this.ensureInitialized();
        rpcRes = await this.postRpc({
          jsonrpc: '2.0',
          id: this.rpcId++,
          method: 'tools/call',
          params: { name: this.toolName, arguments: args },
        });
      } else {
        throw err;
      }
    }

    const toolResult = rpcRes?.result;
    if (toolResult?.isError) {
      const msg = Array.isArray(toolResult.content)
        ? toolResult.content.map((c: any) => c?.text ?? '').join(' ').trim()
        : 'Unknown MCP tool error';
      throw new Error(`Linear MCP tool "${this.toolName}" returned an error: ${msg}`);
    }

    const nodes = extractIssuesArray(toolResult);
    const byId = new Map<string, any>();
    const byUuid = new Map<string, string>();
    const childrenByParent = new Map<string, number>();

    for (const n of nodes) {
      const id = getIdentifier(n);
      if (!id) continue;
      byId.set(id, n);
      if (n.id) byUuid.set(String(n.id), id);
    }

    for (const n of nodes) {
      const pid = getParentIdentifier(n, byUuid);
      if (pid) {
        childrenByParent.set(pid, (childrenByParent.get(pid) ?? 0) + 1);
      }
    }

    const umbrellaNodes = nodes.filter((n) => {
      const id = getIdentifier(n);
      if (!id) return false;
      if (this.umbrellaKeys) return this.umbrellaKeys.has(id);
      const pid = getParentIdentifier(n, byUuid);
      const childCount = (n.children?.nodes?.length ?? 0) || (childrenByParent.get(id) ?? 0);
      return !pid && childCount > 0;
    });
    const umbrellaIdSet = new Set(umbrellaNodes.map((n) => getIdentifier(n)!));

    function findUmbrellaKey(node: any): string | undefined {
      let cur = node;
      let hops = 0;
      while (cur && hops < 6) {
        const pid = getParentIdentifier(cur, byUuid);
        if (!pid) return undefined;
        if (umbrellaIdSet.has(pid)) return pid;
        cur = byId.get(pid);
        hops += 1;
      }
      return undefined;
    }

    const issues: RawIssue[] = [];
    const issueCountsByUmbrella = new Map<string, { total: number; done: number }>();

    for (const n of nodes) {
      const id = getIdentifier(n);
      if (!id || umbrellaIdSet.has(id)) continue;
      const umbrellaKey = findUmbrellaKey(n);
      if (!umbrellaKey) continue;

      const st = getStateInfo(n);
      const lowerState = st.name.toLowerCase();
      const completed = st.type === 'completed' || lowerState === 'done' || lowerState === 'completed';
      const canceled = st.type === 'canceled' || lowerState === 'canceled' || lowerState === 'cancelled';

      const counts = issueCountsByUmbrella.get(umbrellaKey) ?? { total: 0, done: 0 };
      if (!canceled) {
        counts.total += 1;
        if (completed) counts.done += 1;
      }
      issueCountsByUmbrella.set(umbrellaKey, counts);

      const blocksKeys: string[] = [];
      const blockedByKeys: string[] = [];
      for (const rel of n.relations?.nodes ?? n.relations ?? []) {
        const target = (rel?.relatedIssue?.identifier ?? rel?.identifier ?? rel?.issueIdentifier)?.toUpperCase?.();
        if (!target) continue;
        if (rel.type === 'blocks') blocksKeys.push(target);
        if (rel.type === 'blockedBy' || rel.type === 'blocked_by') blockedByKeys.push(target);
      }
      if (Array.isArray(n.blocks)) {
        for (const b of n.blocks) {
          const target = typeof b === 'string' ? b.toUpperCase() : getIdentifier(b);
          if (target && !blocksKeys.includes(target)) blocksKeys.push(target);
        }
      }
      if (Array.isArray(n.blockedBy)) {
        for (const b of n.blockedBy) {
          const target = typeof b === 'string' ? b.toUpperCase() : getIdentifier(b);
          if (target && !blockedByKeys.includes(target)) blockedByKeys.push(target);
        }
      }

      const rawAttachments = Array.isArray(n.attachments?.nodes)
        ? n.attachments.nodes
        : Array.isArray(n.attachments)
          ? n.attachments
          : [];
      const linkedPrUrls: string[] = rawAttachments
        .map((a: any) => (typeof a === 'string' ? a : typeof a?.url === 'string' ? a.url : '').trim())
        .filter((u: string) => /github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(u));

      const parentId = getParentIdentifier(n, byUuid);
      issues.push({
        key: id,
        title: String(n.title ?? id),
        description: n.description ? String(n.description).slice(0, 240) : undefined,
        url: String(n.url ?? ''),
        umbrellaKey,
        parentIssueKey: parentId,
        status: st.name,
        completed,
        canceled,
        blocksKeys,
        blockedByKeys,
        linkedPrUrls: linkedPrUrls.length > 0 ? linkedPrUrls : undefined,
      });
    }

    const umbrellas: RawUmbrella[] = umbrellaNodes.map((n, idx) => {
      const id = getIdentifier(n)!;
      const counts = issueCountsByUmbrella.get(id) ?? { total: 0, done: 0 };
      const st = getStateInfo(n);
      return {
        key: id,
        shortName: String(n.title ?? id),
        title: String(n.title ?? id),
        description: n.description ? String(n.description).split('\n')[0].slice(0, 200) : '',
        url: String(n.url ?? ''),
        status: mapUmbrellaStatus(st.type, st.name),
        color: LINEAR_PALETTE[idx % LINEAR_PALETTE.length],
        totalIssues: counts.total,
        doneIssues: counts.done,
      };
    });

    return { umbrellas, issues };
  }
}
