import { describe, expect, it, vi } from 'vitest';
import { createDefaultMcpToolRegistry } from '../../src/mcp/mcp-tool-registry';
import type { McpToolBackend } from '../../src/mcp/tool-handlers/types';
import type { McpResponseEnvelope } from '../../src/mcp/tool-schemas';

const evidence = [{ path: 'src/orders/service.ts', startLine: 12, endLine: 22, symbolId: 'symbol:OrderService', evidenceType: 'source' as const }];
function envelope(summary: string, data: Record<string, unknown> = {}): McpResponseEnvelope {
  return { summary, evidence, constraints: ['Keep domain code independent of infrastructure.'], nextBestActions: ['Inspect callers.'], data };
}
function backend(empty = false): McpToolBackend {
  const response = empty ? { summary: 'No indexed results.', evidence: [], constraints: [], nextBestActions: ['Rebuild the index.'], data: {} } : envelope('Found relevant local index records.', { symbols: [{ id: 'symbol:OrderService', name: 'OrderService', qualifiedName: 'orders.OrderService', filePath: 'src/orders/service.ts', exported: true }], calls: [], dependencies: [] });
  return {
    searchCode: vi.fn(async () => response), getSymbolGraph: vi.fn(async () => response), getArchitectureRules: vi.fn(async () => envelope('One active rule.', { rules: [{ id: 'domain-boundary' }] })),
    findReusableComponents: vi.fn(async () => envelope('Reusable components found.')), findSimilarImplementations: vi.fn(async () => envelope('Similar implementation found.')),
    findTestEvidence: vi.fn(async () => empty ? response : envelope('Related test found.'))
  };
}

describe('task-oriented MCP tools', () => {
  it('explains project context with flow and evidence', async () => {
    const registry = createDefaultMcpToolRegistry(backend());
    const result = await registry.invoke('understand_project', { topic: 'order lifecycle', depth: 'detailed' }, new AbortController().signal);
    expect(result.summary).toContain('Found relevant');
    expect(result.data).toHaveProperty('flow');
    expect(result.evidence[0]?.path).toBe('src/orders/service.ts');
    expect(result.data).toHaveProperty('context');
  });

  it('plans around reuse, architecture constraints, files, and tests', async () => {
    const registry = createDefaultMcpToolRegistry(backend());
    const result = await registry.invoke('plan_feature', { feature: 'add order cancellation', scope: 'API and service' }, new AbortController().signal);
    expect(result.data).toHaveProperty('implementationPlan');
    expect(result.data).toHaveProperty('reusableComponents');
    expect(result.data).toHaveProperty('testPlan');
    expect(result.constraints).toContain('Keep domain code independent of infrastructure.');
  });

  it('distinguishes tentative bug hypotheses from evidence and flags missing tests', async () => {
    const registry = createDefaultMcpToolRegistry(backend());
    const result = await registry.invoke('diagnose_bug', { symptom: 'orders fail to save', observedBehavior: '500 response' }, new AbortController().signal);
    const hypotheses = result.data.rankedHypotheses as { confirmed: boolean; confidence: string }[];
    expect(hypotheses[0]?.confirmed).toBe(false);
    expect(hypotheses[0]?.confidence).toBe('low');
    expect(result.data).toHaveProperty('recommendedInvestigation');
    expect(result.data).toHaveProperty('missingTestCoverage');
  });

  it('returns change impact and likely public API risks', async () => {
    const registry = createDefaultMcpToolRegistry(backend());
    const result = await registry.invoke('get_change_impact', { symbolOrFile: 'symbol:OrderService', proposedChange: 'change method signature' }, new AbortController().signal);
    expect(result.data).toHaveProperty('affectedFiles');
    expect(result.data).toHaveProperty('riskLevel');
    expect(result.data).toHaveProperty('breakingChanges');
    expect(result.data).toHaveProperty('requiredTests');
  });

  it('rejects invalid input through Zod validation', async () => {
    const registry = createDefaultMcpToolRegistry(backend());
    await expect(registry.invoke('understand_project', { topic: '' }, new AbortController().signal)).rejects.toThrow(/Invalid input/);
  });

  it('reports missing-index evidence gaps without asserting a cause', async () => {
    const registry = createDefaultMcpToolRegistry(backend(true));
    const result = await registry.invoke('diagnose_bug', { symptom: 'unexpected result' }, new AbortController().signal);
    const hypotheses = result.data.rankedHypotheses as { confidence: string; confirmed: boolean }[];
    expect(result.evidence).toHaveLength(0);
    expect(hypotheses[0]).toMatchObject({ confidence: 'none', confirmed: false });
    expect(result.nextBestActions).toContain('Rebuild the index.');
  });
});
