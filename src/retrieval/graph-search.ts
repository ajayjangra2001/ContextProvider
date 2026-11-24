import type { GraphTraversalDirection, ImpactAnalysisResult, RetrievalCandidate, SymbolRecord } from '../types';
import { estimateTokens } from '../utils/tokens';
import { CallGraph } from '../analysis/call-graph';
import { DependencyGraph } from '../analysis/dependency-graph';

export class GraphSearch {
  public constructor(private readonly dependencies: DependencyGraph, private readonly calls: CallGraph) {}

  public searchFiles(startPath: string, direction: 'dependencies' | 'dependents' | 'both' = 'both', depth = 3): RetrievalCandidate[] {
    return this.dependencies.traverse(startPath, direction, depth).map((item) => {
      const content = `${direction} file ${item.filePath} at graph depth ${item.depth}`;
      return { id: `graph:file:${item.filePath}`, content, evidence: [{ path: item.filePath, evidenceType: 'dependency' }], relevanceScore: 1 / item.depth, sourceKind: 'dependency', tokenEstimate: estimateTokens(content) };
    });
  }

  public traverseSymbol(symbolId: string, direction: GraphTraversalDirection = 'both', depth = 3): RetrievalCandidate[] {
    const traversed = this.calls.traverse(symbolId, { direction, maxDepth: depth });
    return traversed.map(({ symbol, depth: level, relationship }) => this.symbolCandidate(symbol, level, relationship));
  }

  public analyzeImpact(target: string, depth = 5): ImpactAnalysisResult { return this.calls.analyzeImpact(target, depth); }

  private symbolCandidate(symbol: SymbolRecord, depth: number, relationship: string): RetrievalCandidate {
    const content = `${relationship} ${symbol.qualifiedName} (${symbol.filePath}:${symbol.location.startLine})`;
    return { id: `graph:symbol:${symbol.id}`, content, evidence: [{ path: symbol.filePath, startLine: symbol.location.startLine, endLine: symbol.location.endLine, symbolId: symbol.id, evidenceType: 'dependency' }], relevanceScore: 1 / depth, sourceKind: 'dependency', tokenEstimate: estimateTokens(content) };
  }
}
