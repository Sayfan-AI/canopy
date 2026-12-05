import type { IssueTrackerAdapter, RawIssue, RawUmbrella, UmbrellaStatus } from '@canopy/core';

interface LinearAdapterOptions {
  apiKey: string;
  team?: string;
  project?: string;
  umbrellaKeys?: string[];
}

const LINEAR_PALETTE = ['#1B707B', '#2F7A52', '#C0392B', '#B86A14', '#6D4AFF', '#0E7490'];

const LINEAR_ISSUES_QUERY = `
query CanopyIssues($filter: IssueFilter) {
  issues(first: 250, filter: $filter) {
    nodes {
      identifier
      title
      description
      url
      state { name type }
      parent { identifier }
      children(first: 100) {
        nodes { identifier }
      }
      relations(first: 50) {
        nodes {
          type
          relatedIssue { identifier }
        }
      }
    }
  }
}
`;

function mapUmbrellaStatus(stateType: string | undefined, stateName: string | undefined): UmbrellaStatus {
  const lower = (stateName ?? '').toLowerCase();
  if (stateType === 'completed' || stateType === 'canceled') return 'done';
  if (lower.includes('park') || lower.includes('defer') || stateType === 'backlog') return 'parked';
  return 'active';
}

export class LinearTrackerAdapter implements IssueTrackerAdapter {
  readonly name = 'Linear GraphQL';
  private readonly apiKey: string;
  private readonly team?: string;
  private readonly project?: string;
  private readonly umbrellaKeys?: Set<string>;

  constructor(opts: LinearAdapterOptions) {
    this.apiKey = opts.apiKey;
    this.team = opts.team;
    this.project = opts.project;
    this.umbrellaKeys = opts.umbrellaKeys?.length
      ? new Set(opts.umbrellaKeys.map((k) => k.toUpperCase()))
      : undefined;
  }

  async fetchUmbrellasAndIssues(): Promise<{ umbrellas: RawUmbrella[]; issues: RawIssue[] }> {
    const filter: Record<string, any> = {};
    if (this.team) filter.team = { name: { eqIgnoreCase: this.team } };
    if (this.project) filter.project = { name: { eqIgnoreCase: this.project } };

    const res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: {
        authorization: this.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query: LINEAR_ISSUES_QUERY, variables: { filter } }),
    });
    if (!res.ok) {
      throw new Error(`Linear GraphQL error (${res.status})`);
    }
    const json = (await res.json()) as { data?: any; errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      throw new Error(`Linear GraphQL errors: ${json.errors.map((e) => e.message).join('; ')}`);
    }

    const nodes: any[] = json.data?.issues?.nodes ?? [];
    const byId = new Map<string, any>(nodes.map((n) => [String(n.identifier).toUpperCase(), n]));

    // Identify umbrella roots (explicit keys or top-level issues with children)
    const umbrellaNodes = nodes.filter((n) => {
      const id = String(n.identifier).toUpperCase();
      if (this.umbrellaKeys) return this.umbrellaKeys.has(id);
      return !n.parent && (n.children?.nodes?.length ?? 0) > 0;
    });
    const umbrellaIdSet = new Set(umbrellaNodes.map((n) => String(n.identifier).toUpperCase()));

    // Walk up parent chain to find the owning umbrella root (supports 2-level and 3-level hierarchies)
    function findUmbrellaKey(node: any): string | undefined {
      let cur = node;
      let hops = 0;
      while (cur?.parent?.identifier && hops < 6) {
        const pid = String(cur.parent.identifier).toUpperCase();
        if (umbrellaIdSet.has(pid)) return pid;
        cur = byId.get(pid);
        hops += 1;
      }
      return undefined;
    }

    const issues: RawIssue[] = [];
    const issueCountsByUmbrella = new Map<string, { total: number; done: number }>();

    for (const n of nodes) {
      const id = String(n.identifier).toUpperCase();
      if (umbrellaIdSet.has(id)) continue;
      const umbrellaKey = findUmbrellaKey(n);
      if (!umbrellaKey) continue;

      const completed = n.state?.type === 'completed';
      const canceled = n.state?.type === 'canceled';
      const counts = issueCountsByUmbrella.get(umbrellaKey) ?? { total: 0, done: 0 };
      if (!canceled) {
        counts.total += 1;
        if (completed) counts.done += 1;
      }
      issueCountsByUmbrella.set(umbrellaKey, counts);

      const blocksKeys: string[] = [];
      const blockedByKeys: string[] = [];
      for (const rel of n.relations?.nodes ?? []) {
        const target = rel?.relatedIssue?.identifier?.toUpperCase();
        if (!target) continue;
        if (rel.type === 'blocks') blocksKeys.push(target);
        if (rel.type === 'blockedBy') blockedByKeys.push(target);
      }

      const parentId = n.parent?.identifier ? String(n.parent.identifier).toUpperCase() : undefined;
      issues.push({
        key: id,
        title: n.title,
        description: n.description ? String(n.description).slice(0, 240) : undefined,
        url: n.url,
        umbrellaKey,
        parentIssueKey: parentId,
        status: n.state?.name ?? 'Open',
        completed,
        canceled,
        blocksKeys,
        blockedByKeys,
      });
    }

    const umbrellas: RawUmbrella[] = umbrellaNodes.map((n, idx) => {
      const id = String(n.identifier).toUpperCase();
      const counts = issueCountsByUmbrella.get(id) ?? { total: 0, done: 0 };
      return {
        key: id,
        shortName: String(n.title).slice(0, 34),
        title: n.title,
        description: n.description ? String(n.description).split('\n')[0].slice(0, 200) : '',
        url: n.url,
        status: mapUmbrellaStatus(n.state?.type, n.state?.name),
        color: LINEAR_PALETTE[idx % LINEAR_PALETTE.length],
        totalIssues: counts.total,
        doneIssues: counts.done,
      };
    });

    return { umbrellas, issues };
  }
}
