import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultMcpToolRegistry } from '../../src/mcp/mcp-tool-registry';
import { McpServer } from '../../src/mcp/mcp-server';
import type { McpToolBackend } from '../../src/mcp/tool-handlers/types';
import type { McpResponseEnvelope } from '../../src/mcp/tool-schemas';
import type { IndexStatus } from '../../src/types';

const ok: McpResponseEnvelope = { summary: 'Found local matches.', evidence: [{ path: 'src/a.ts', startLine: 1, evidenceType: 'source' }], constraints: [], nextBestActions: ['Inspect the file.'], data: { count: 1 } };
function backend(overrides: Partial<McpToolBackend> = {}): McpToolBackend {
  const answer = async (): Promise<McpResponseEnvelope> => ok;
  return { searchCode: answer, getSymbolGraph: answer, getArchitectureRules: answer, findReusableComponents: answer, findSimilarImplementations: answer, findTestEvidence: answer, ...overrides };
}
function createServer(overrides: { consent?: boolean; status?: IndexStatus; backend?: McpToolBackend; timeoutMs?: number } = {}): McpServer {
  return new McpServer({ registry: createDefaultMcpToolRegistry(overrides.backend ?? backend()), hasConsent: () => overrides.consent ?? true, getIndexStatus: async () => overrides.status ?? { state: 'ready', indexedFiles: 1 }, timeoutMs: overrides.timeoutMs ?? 100 });
}
async function initialize(server: McpServer): Promise<void> { await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }); }
function call(id: string | number, args: unknown = { query: 'cache' }): unknown { return { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_code', arguments: args } }; }

describe('McpServer', () => {
  it('starts on newline-delimited stdio and lists only approved tools', async () => {
    const server = createServer(); const input = new PassThrough(); const output = new PassThrough(); let outputText = '';
    output.on('data', (chunk: Buffer) => { outputText += chunk.toString('utf8'); });
    server.start(input, output);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    await waitFor(() => outputText.includes('2025-06-18'));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    await waitFor(() => outputText.includes('search_code'));
    const responses = outputText.trim().split('\n').map((line) => JSON.parse(line) as { result?: { tools?: { name: string }[]; serverInfo?: { version: string } } });
    expect(responses[0]?.result?.serverInfo?.version).toBe('1.0.0');
    expect(responses[1]?.result?.tools?.map((tool) => tool.name).sort()).toEqual([
      'diagnose_bug', 'find_reusable_components', 'find_similar_implementations', 'find_test_evidence',
      'get_architecture_rules', 'get_change_impact', 'get_symbol_graph', 'plan_feature', 'search_code', 'understand_project'
    ]);
    server.dispose(); input.destroy(); output.destroy();
  });
  it('processes multiple bounded frames in one large input chunk', async () => {
    const server = createServer(); const input = new PassThrough(); const output = new PassThrough(); let outputText = '';
    output.on('data', (chunk: Buffer) => { outputText += chunk.toString('utf8'); });
    server.start(input, output);
    const frames = Array.from({ length: 1_100 }, (_, index) => JSON.stringify({
      jsonrpc: '2.0', id: index + 1, method: 'ping', params: { padding: 'x'.repeat(1_000) }
    }));
    input.write(`${frames.join('\n')}\n`);
    await waitFor(() => (outputText.match(/"jsonrpc":"2\.0"/g) ?? []).length === 1_100);
    expect(outputText.match(/"jsonrpc":"2\.0"/g)).toHaveLength(1_100);
    expect(outputText).not.toContain('size limit');
    server.dispose(); input.destroy(); output.destroy();
  });

  it('validates tool input and returns the structured response envelope', async () => {
    const server = createServer(); await initialize(server);
    const response = await server.handleMessage(call(2)) as { result: { structuredContent: McpResponseEnvelope; isError: boolean } };
    expect(response.result).toMatchObject({ isError: false, structuredContent: ok });
  });
  it('returns useful validation errors', async () => {
    const server = createServer(); await initialize(server);
    const response = await server.handleMessage(call(3, { query: '' })) as { result: { isError: boolean; structuredContent: McpResponseEnvelope } };
    expect(response.result.isError).toBe(true);
    expect(response.result.structuredContent.summary).toContain('Invalid input');
  });
  it('rejects traversal paths and oversized user queries', async () => {
    const server = createServer(); await initialize(server);
    const traversal = await server.handleMessage(call(30, { query: 'test', paths: ['../../.ssh/id_rsa'] })) as { result: { isError: boolean } };
    const oversized = await server.handleMessage(call(31, { query: 'x'.repeat(4_001) })) as { result: { isError: boolean } };
    expect(traversal.result.isError).toBe(true);
    expect(oversized.result.isError).toBe(true);
  });
  it('redacts secret values from tool results before returning them', async () => {
    const sensitive = backend({ searchCode: async () => ({ ...ok, summary: 'Bearer token-secret', data: { apiKey: 'password=super-secret' } }) });
    const server = createServer({ backend: sensitive }); await initialize(server);
    const result = await server.handleMessage(call(32)) as { result: { structuredContent: McpResponseEnvelope } };
    expect(JSON.stringify(result)).not.toContain('token-secret');
    expect(JSON.stringify(result)).not.toContain('super-secret');
  });
  it('denies tools without consent and refuses an unready index', async () => {
    const denied = createServer({ consent: false }); await initialize(denied);
    const deniedResult = await denied.handleMessage(call(4)) as { result: { structuredContent: McpResponseEnvelope } };
    expect(deniedResult.result.structuredContent.data.code).toBe('PERMISSION_DENIED');
    const unready = createServer({ status: { state: 'indexing', indexedFiles: 0, totalFiles: 4 } }); await initialize(unready);
    const unreadyResult = await unready.handleMessage(call(5)) as { result: { structuredContent: McpResponseEnvelope } };
    expect(unreadyResult.result.structuredContent.summary).toContain('not ready');
  });
  it('cancels in-flight work and enforces tool timeouts', async () => {
    const cancellableBackend = backend({ searchCode: (_input, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
    const server = createServer({ backend: cancellableBackend, timeoutMs: 1_000 }); await initialize(server);
    const pending = server.handleMessage(call('cancel-me'));
    await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancel-me', reason: 'test' } });
    const cancelled = await pending as { result: { structuredContent: McpResponseEnvelope } };
    expect(cancelled.result.structuredContent.summary).toContain('cancelled');

    const hanging = backend({ searchCode: () => new Promise(() => undefined) });
    const timed = createServer({ backend: hanging, timeoutMs: 10 }); await initialize(timed);
    const timeoutResponse = await timed.handleMessage(call(8)) as { result: { structuredContent: McpResponseEnvelope } };
    expect(timeoutResponse.result.structuredContent.summary).toContain('timed out');
  });
  it('emits one start and one terminal activity record with accurate cancellation status', async () => {
    const starts: { name: string; id: string | number; at: string }[] = [];
    const completions: { status: string; startedAt: string; completedAt: string }[] = [];
    const cancellableBackend = backend({
      searchCode: (_input, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    });
    const server = new McpServer({
      registry: createDefaultMcpToolRegistry(cancellableBackend),
      hasConsent: () => true,
      getIndexStatus: async () => ({ state: 'ready', indexedFiles: 1 }),
      timeoutMs: 1_000,
      onToolStart: (name, id, at) => { starts.push({ name, id, at }); },
      onToolResponse: (_name, _response, _duration, execution) => {
        completions.push({ status: execution.status, startedAt: execution.startedAt, completedAt: execution.completedAt });
      }
    });
    await initialize(server);
    const pending = server.handleMessage(call('activity-id'));
    await waitFor(() => starts.length === 1);
    await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'activity-id' } });
    await pending;

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ name: 'search_code', id: 'activity-id' });
    expect(completions).toHaveLength(1);
    expect(completions[0]?.status).toBe('cancelled');
    expect(Date.parse(completions[0]!.completedAt)).toBeGreaterThanOrEqual(Date.parse(completions[0]!.startedAt));
    server.dispose();
  });
  it('assigns a new execution identity when a completed protocol request ID is reused', async () => {
    const starts: { requestId: string | number; executionId: string; serverSessionId: string }[] = [];
    const completions: { requestId: string | number; executionId: string; serverSessionId: string }[] = [];
    const server = new McpServer({
      registry: createDefaultMcpToolRegistry(backend()),
      hasConsent: () => true,
      getIndexStatus: async () => ({ state: 'ready', indexedFiles: 1 }),
      onToolStart: (tool, requestId, _startedAt, identity) => {
        expect(tool).toBe('search_code');
        starts.push({ requestId, ...identity });
      },
      onToolResponse: (_tool, _response, _duration, execution) => {
        completions.push({
          requestId: execution.requestId,
          executionId: execution.executionId,
          serverSessionId: execution.serverSessionId
        });
      }
    });
    await initialize(server);
    await server.handleMessage(call('reused-id'));
    await server.handleMessage(call('reused-id'));

    expect(starts).toHaveLength(2);
    expect(completions).toHaveLength(2);
    expect(starts.map((item) => item.requestId)).toEqual(['reused-id', 'reused-id']);
    expect(new Set(starts.map((item) => item.executionId)).size).toBe(2);
    expect(new Set(starts.map((item) => item.serverSessionId)).size).toBe(1);
    expect(completions.map((item) => item.executionId)).toEqual(starts.map((item) => item.executionId));
    server.dispose();
  });
  it('does not record a late result after timeout as a second returned response', async () => {
    let responseCount = 0;
    const lateBackend = backend({
      searchCode: () => new Promise((resolve) => setTimeout(() => resolve(ok), 150))
    });
    const server = new McpServer({
      registry: createDefaultMcpToolRegistry(lateBackend),
      hasConsent: () => true,
      getIndexStatus: async () => ({ state: 'ready', indexedFiles: 1 }),
      timeoutMs: 100,
      onToolResponse: () => { responseCount += 1; }
    });
    await initialize(server);
    const response = await server.handleMessage(call(81)) as { result: { structuredContent: McpResponseEnvelope } };
    expect(response.result.structuredContent.summary).toContain('timed out');
    await new Promise((resolve) => setTimeout(resolve, 170));
    expect(responseCount).toBe(1);
  });
  it('applies the request timeout to consent and index checks too', async () => {
    const server = new McpServer({
      registry: createDefaultMcpToolRegistry(backend()),
      hasConsent: () => new Promise<boolean>(() => undefined),
      getIndexStatus: async () => ({ state: 'ready', indexedFiles: 1 }),
      timeoutMs: 10
    });
    await initialize(server);
    const response = await server.handleMessage(call(80)) as { result: { structuredContent: McpResponseEnvelope } };
    expect(response.result.structuredContent.summary).toContain('timed out');
  });
  it('records actual compacted response metrics and measures the complete RPC response', async () => {
    let metric: { requestId: string | number; responseBytes: number; estimatedTokens: number; truncated: boolean; indexRevision?: string } | undefined;
    const largeResponse: McpResponseEnvelope = {
      summary: 'Bounded search results.',
      evidence: [],
      constraints: ['Keep responses local.'],
      nextBestActions: ['Narrow the search.'],
      data: { context: 'Context block '.repeat(2_000), results: Array.from({ length: 60 }, (_, index) => ({ path: `src/${index}.ts` })) }
    };
    const server = new McpServer({
      registry: createDefaultMcpToolRegistry(backend({ searchCode: async () => largeResponse })),
      hasConsent: () => true,
      getIndexStatus: async () => ({ state: 'ready', indexedFiles: 1 }),
      getIndexRevision: () => 'revision-1',
      onToolResponse: (_tool, _response, _duration, execution) => { metric = execution; }
    });
    await initialize(server);
    const rpc = await server.handleMessage(call('measured')) as { jsonrpc: string; id: string; result: { content: { text: string }[]; structuredContent: McpResponseEnvelope } };
    expect(metric?.truncated).toBe(true);
    expect(metric?.indexRevision).toBe('revision-1');
    expect(metric?.responseBytes).toBe(Buffer.byteLength(JSON.stringify(rpc), 'utf8'));
    expect(rpc.result.content[0]?.text).toBe(rpc.result.structuredContent.summary);
    expect(rpc.result.content[0]?.text).not.toContain('Context block');
  });
  it('converts backend exceptions to MCP tool error responses', async () => {
    const failed = backend({ searchCode: async () => { throw new Error('private implementation detail'); } });
    const server = createServer({ backend: failed }); await initialize(server);
    const response = await server.handleMessage(call(9)) as { result: { isError: boolean; structuredContent: McpResponseEnvelope } };
    expect(response.result.isError).toBe(true);
    expect(response.result.structuredContent.data.code).toBe('MCP_TOOL_FAILED');
  });
  it('bounds stdio messages and rejects oversized frames', async () => {
    const server = createServer(); const input = new PassThrough(); const output = new PassThrough(); let text = '';
    output.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    server.start(input, output);
    input.write('x'.repeat(1_000_001));
    await waitFor(() => text.includes('size limit'));
    expect(text).toContain('MCP request exceeds the message size limit.');
    server.dispose(); input.destroy(); output.destroy();
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let count = 0; count < 50; count++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 2)); }
  throw new Error('Timed out waiting for stdio response.');
}
