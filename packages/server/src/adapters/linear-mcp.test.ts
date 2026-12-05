import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'vitest';
import { LinearMcpTrackerAdapter } from './linear-mcp.js';

function startMockMcpServer(opts: { mode?: 'json' | 'sse' | 'unauthorized'; expectedToken?: string }) {
  const calls: Array<{ method: string; sessionId?: string; auth?: string; params?: any }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const auth = req.headers.authorization;
      if (opts.mode === 'unauthorized' || (opts.expectedToken && auth !== `Bearer ${opts.expectedToken}`)) {
        res.statusCode = 401;
        res.end('Unauthorized');
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({
        method: body.method,
        sessionId: req.headers['mcp-session-id'] as string | undefined,
        auth,
        params: body.params,
      });

      if (body.method === 'initialize') {
        res.setHeader('mcp-session-id', 'sess-123');
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          }),
        );
        return;
      }

      if (body.method === 'notifications/initialized') {
        res.statusCode = 202;
        res.end();
        return;
      }

      if (body.method === 'tools/call') {
        const issuesPayload = {
          issues: [
            {
              id: 'u-1',
              identifier: 'FTL-100',
              title: 'Alcubierre Warp Drive',
              description: 'Core warp drive umbrella',
              url: 'https://linear.app/example/issue/FTL-100',
              status: 'In Progress',
            },
            {
              id: 'i-1',
              identifier: 'FTL-101',
              title: 'Containment ring',
              url: 'https://linear.app/example/issue/FTL-101',
              parentId: 'u-1',
              status: 'In Review',
              blocks: ['FTL-102'],
            },
            {
              id: 'i-2',
              identifier: 'FTL-102',
              title: 'Curvature gradient',
              url: 'https://linear.app/example/issue/FTL-102',
              parentId: 'u-1',
              status: 'Done',
              blockedBy: ['FTL-101'],
            },
          ],
        };

        const rpcResp = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(issuesPayload) }],
          },
        };

        if (opts.mode === 'sse') {
          res.setHeader('content-type', 'text/event-stream');
          res.end(`event: message\ndata: ${JSON.stringify(rpcResp)}\n\n`);
          return;
        }

        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(rpcResp));
        return;
      }

      res.statusCode = 400;
      res.end('Unknown method');
    });
  });

  return new Promise<{ url: string; calls: typeof calls; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        calls,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('LinearMcpTrackerAdapter fetches umbrellas, sub-issues, and relations over Streamable HTTP JSON', async () => {
  const mock = await startMockMcpServer({ mode: 'json', expectedToken: 'test-mcp-token' });
  try {
    const adapter = new LinearMcpTrackerAdapter({
      mcpUrl: mock.url,
      token: 'test-mcp-token',
      team: 'Propulsion',
      project: 'Interstellar Transit',
    });

    const { umbrellas, issues } = await adapter.fetchUmbrellasAndIssues();

    assert.equal(umbrellas.length, 1);
    assert.equal(umbrellas[0].key, 'FTL-100');
    assert.equal(umbrellas[0].totalIssues, 2);
    assert.equal(umbrellas[0].doneIssues, 1);

    assert.equal(issues.length, 2);
    const ftl101 = issues.find((i) => i.key === 'FTL-101');
    const ftl102 = issues.find((i) => i.key === 'FTL-102');
    assert.ok(ftl101);
    assert.ok(ftl102);
    assert.deepEqual(ftl101.blocksKeys, ['FTL-102']);
    assert.deepEqual(ftl102.blockedByKeys, ['FTL-101']);
    assert.equal(ftl102.completed, true);

    assert.equal(mock.calls[0].method, 'initialize');
    assert.equal(mock.calls[1].method, 'notifications/initialized');
    assert.equal(mock.calls[2].method, 'tools/call');
    assert.equal(mock.calls[2].sessionId, 'sess-123');
    assert.equal(mock.calls[2].params.name, 'list_issues');
  } finally {
    await mock.close();
  }
});

test('LinearMcpTrackerAdapter parses text/event-stream MCP responses', async () => {
  const mock = await startMockMcpServer({ mode: 'sse' });
  try {
    const adapter = new LinearMcpTrackerAdapter({ mcpUrl: mock.url });
    const { umbrellas, issues } = await adapter.fetchUmbrellasAndIssues();
    assert.equal(umbrellas.length, 1);
    assert.equal(issues.length, 2);
  } finally {
    await mock.close();
  }
});

test('LinearMcpTrackerAdapter reports actionable auth error on HTTP 401', async () => {
  const mock = await startMockMcpServer({ mode: 'unauthorized' });
  try {
    const adapter = new LinearMcpTrackerAdapter({ mcpUrl: mock.url });
    await assert.rejects(() => adapter.fetchUmbrellasAndIssues(), /rejected authentication \(HTTP 401\)/);
  } finally {
    await mock.close();
  }
});
