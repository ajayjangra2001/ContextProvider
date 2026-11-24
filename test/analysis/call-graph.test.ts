import { describe, expect, it } from 'vitest';
import { CallGraph } from '../../src/analysis/call-graph';
import type { CallEdge, SymbolRecord, SymbolRelationship } from '../../src/types';

function symbol(id: string, options: Partial<SymbolRecord> = {}): SymbolRecord {
  return { id, filePath: `src/${id}.ts`, name: id, qualifiedName: id, kind: 'function', languageId: 'typescript', location: { path: `src/${id}.ts`, startLine: 1, startColumn: 0, endLine: 20, endColumn: 1 }, exported: false, decorators: [], dependencies: [], testRelationships: [], ...options };
}
function call(callerSymbolId: string, calleeSymbolId: string, calleeName = calleeSymbolId): CallEdge {
  return { callerSymbolId, calleeSymbolId, calleeName, location: { path: `src/${callerSymbolId}.ts`, startLine: 2, startColumn: 1, endLine: 2, endColumn: 5 }, isResolved: true };
}

describe('CallGraph', () => {
  it('supports callers and callees traversal', () => {
    const graph = CallGraph.fromIndex({ symbols: [symbol('a'), symbol('b'), symbol('c')], callEdges: [call('a', 'b'), call('b', 'c')] });
    expect(graph.traverse('b', { direction: 'callers' }).map((item) => item.symbol.id)).toEqual(['a']);
    expect(graph.traverse('b', { direction: 'callees' }).map((item) => item.symbol.id)).toEqual(['c']);
    expect(graph.getCalleesOf('b').map((item) => item.id)).toEqual(['c']);
  });
  it('protects cyclic calls and returns deterministic results', () => {
    const graph = CallGraph.fromIndex({ symbols: [symbol('a'), symbol('b'), symbol('c')], callEdges: [call('a', 'b'), call('b', 'c'), call('c', 'a')] });
    expect(graph.traverse('a', { direction: 'callees', maxDepth: 20 }).map((item) => item.symbol.id)).toEqual(['b', 'c']);
  });
  it('bounds results for a wide graph', () => {
    const symbols = Array.from({ length: 250 }, (_, index) => symbol(`node-${index}`));
    const graph = CallGraph.fromIndex({ symbols, callEdges: symbols.slice(1).map((item) => call('node-0', item.id)) });
    expect(graph.traverse('node-0', { direction: 'callees', maxDepth: 1 })).toHaveLength(100);
  });
  it('finds implementations and calculates impact, breaking risk, and test areas', () => {
    const api = symbol('IStorage', { kind: 'interface', exported: true });
    const impl = symbol('Storage', { kind: 'class' });
    const caller = symbol('Service', { filePath: 'src/Service.ts', location: { path: 'src/Service.ts', startLine: 1, startColumn: 0, endLine: 20, endColumn: 1 }, testRelationships: ['test/Service.test.ts'] });
    const relationships: SymbolRelationship[] = [{ kind: 'implements', fromSymbolId: impl.id, toSymbolId: api.id, targetName: api.name, location: api.location }];
    const graph = CallGraph.fromIndex({ symbols: [api, impl, caller], relationships, callEdges: [call(caller.id, api.id)] });
    expect(graph.getImplementations(api.id).map((item) => item.id)).toEqual(['Storage']);
    const impact = graph.analyzeImpact(api.id);
    expect(impact).toMatchObject({ riskLevel: 'medium', affectedSymbols: [caller, impl], affectedFiles: ['src/Service.ts', 'src/Storage.ts'] });
    expect(impact.likelyBreakingChanges[0]).toContain('IStorage');
    expect(impact.requiredTestAreas).toEqual(['test/Service.test.ts']);
  });
});
