import { describe, expect, it, vi } from 'vitest';
import { createDefaultMcpToolRegistry } from '../../src/mcp/mcp-tool-registry';
import type { McpToolBackend } from '../../src/mcp/tool-handlers/types';
import type { McpResponseEnvelope } from '../../src/mcp/tool-schemas';

const envelope: McpResponseEnvelope = { summary: 'Local evidence.', evidence: [], constraints: [], nextBestActions: [], data: { items: [] } };
function mockBackend(): McpToolBackend {
  const reply = (): ReturnType<typeof vi.fn> => vi.fn(async () => envelope);
  return { searchCode: reply(), getSymbolGraph: reply(), getArchitectureRules: reply(), findReusableComponents: reply(), findSimilarImplementations: reply(), findTestEvidence: reply() };
}
describe('MCP tool handlers and schemas', () => {
  it('registers the retrieval and task-oriented tools and validates retrieval invocations', async () => {
    const backend = mockBackend(); const registry = createDefaultMcpToolRegistry(backend); const controller = new AbortController();
    const cases: readonly [string, unknown][] = [
      ['search_code', { query: 'cache' }], ['get_symbol_graph', { symbolId: 'symbol-1' }], ['get_architecture_rules', {}],
      ['find_reusable_components', { query: 'cache utility' }], ['find_similar_implementations', { query: 'local cache' }], ['find_test_evidence', { filePath: 'src/cache.ts' }]
    ];
    expect(registry.listTools()).toHaveLength(10);
    for (const [name, input] of cases) expect(await registry.invoke(name, input, controller.signal)).toEqual(envelope);
    expect(backend.searchCode).toHaveBeenCalledOnce();
    expect(backend.getSymbolGraph).toHaveBeenCalledOnce();
    expect(backend.getArchitectureRules).toHaveBeenCalledOnce();
    expect(backend.findReusableComponents).toHaveBeenCalledOnce();
    expect(backend.findSimilarImplementations).toHaveBeenCalledOnce();
    expect(backend.findTestEvidence).toHaveBeenCalledOnce();
  });
  it('rejects invalid input and invalid backend output', async () => {
    const registry = createDefaultMcpToolRegistry(mockBackend()); const controller = new AbortController();
    await expect(registry.invoke('search_code', { query: '', extra: 'no' }, controller.signal)).rejects.toThrow('Invalid input');
    const badBackend = mockBackend(); badBackend.searchCode = async () => ({ summary: 'missing envelope fields' }) as unknown as McpResponseEnvelope;
    await expect(createDefaultMcpToolRegistry(badBackend).invoke('search_code', { query: 'x' }, controller.signal)).rejects.toThrow('failed');
  });
});
