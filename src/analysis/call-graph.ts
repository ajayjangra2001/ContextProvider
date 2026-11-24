import type { CallEdge, GraphRelationshipKind, GraphTraversalOptions, GraphTraversalResult, ImpactAnalysisResult, ReferenceRecord, SymbolRecord, SymbolRelationship, TestRecord } from '../types';
import { normalizePath } from '../utils/paths';
import { MAX_GRAPH_DEPTH, MAX_RETRIEVAL_RESULTS } from '../constants';

interface SymbolEdge { readonly from: string; readonly to: string; readonly kind: GraphRelationshipKind; }
const MAX_GRAPH_SYMBOLS = 100_000;
const MAX_GRAPH_EDGES = 200_000;
export interface CallGraphInput {
  readonly symbols?: readonly SymbolRecord[];
  readonly references?: readonly ReferenceRecord[];
  readonly relationships?: readonly SymbolRelationship[];
  readonly callEdges?: readonly CallEdge[];
  readonly testRecords?: readonly TestRecord[];
}

/** In-memory deterministic graph of calls, type relations, references, and tests. */
export class CallGraph {
  private readonly outgoing = new Map<string, CallEdge[]>();
  private readonly incoming = new Map<string, CallEdge[]>();
  private readonly edges = new Map<string, SymbolEdge>();
  private readonly relationshipsOutgoing = new Map<string, SymbolEdge[]>();
  private readonly relationshipsIncoming = new Map<string, SymbolEdge[]>();
  private readonly symbols = new Map<string, SymbolRecord>();
  private readonly tests: readonly TestRecord[];
  private callEdgeCount = 0;

  public constructor(edges: readonly CallEdge[] = [], input: Omit<CallGraphInput, 'callEdges'> = {}) {
    this.tests = input.testRecords ?? [];
    for (const symbol of (input.symbols ?? []).slice(0, MAX_GRAPH_SYMBOLS)) this.symbols.set(symbol.id, symbol);
    const symbolsByFile = new Map<string, SymbolRecord[]>();
    for (const symbol of this.symbols.values()) {
      const filePath = normalizePath(symbol.filePath);
      const records = symbolsByFile.get(filePath) ?? [];
      records.push(symbol);
      symbolsByFile.set(filePath, records);
    }
    for (const edge of edges) this.addEdge(edge);
    for (const edge of input.relationships ?? []) if (edge.fromSymbolId && edge.toSymbolId) this.addRelationship(edge.fromSymbolId, edge.toSymbolId, edge.kind);
    for (const reference of input.references ?? []) {
      if (!reference.resolvedSymbolId) continue;
      const source = findContainingSymbol(symbolsByFile.get(normalizePath(reference.sourcePath)) ?? [], reference.location.startLine);
      if (source && source.id !== reference.resolvedSymbolId) this.addRelationship(source.id, reference.resolvedSymbolId, reference.kind === 'call' ? 'calls' : 'type-reference');
    }
    for (const symbol of input.symbols ?? []) for (const relatedId of symbol.testRelationships) if (this.symbols.has(relatedId)) this.addRelationship(symbol.id, relatedId, 'test-relationship');
    for (const test of this.tests) {
      const testSymbol = findContainingSymbol(symbolsByFile.get(normalizePath(test.path)) ?? [], test.location.startLine);
      if (testSymbol) for (const targetId of test.targetSymbolIds) this.addRelationship(targetId, testSymbol.id, 'test-relationship');
    }
  }

  public static fromIndex(input: CallGraphInput): CallGraph { return new CallGraph(input.callEdges ?? [], input); }

  public addEdge(edge: CallEdge): void {
    if (this.callEdgeCount >= MAX_GRAPH_EDGES) return;
    const safeEdge = { ...edge, location: { ...edge.location } };
    if (!append(this.outgoing, safeEdge.callerSymbolId, safeEdge)) return;
    this.callEdgeCount += 1;
    if (safeEdge.calleeSymbolId) {
      append(this.incoming, safeEdge.calleeSymbolId, safeEdge);
      this.addRelationship(safeEdge.callerSymbolId, safeEdge.calleeSymbolId, 'calls');
    }
  }
  public addEdges(edges: readonly CallEdge[]): void { for (const edge of edges) this.addEdge(edge); }
  public addRelationship(fromSymbolId: string, toSymbolId: string, kind: GraphRelationshipKind): void {
    const key = `${fromSymbolId}\0${toSymbolId}\0${kind}`;
    if (this.edges.size >= MAX_GRAPH_EDGES && !this.edges.has(key)) return;
    if (this.edges.has(key)) return;
    const edge = { from: fromSymbolId, to: toSymbolId, kind };
    this.edges.set(key, edge);
    appendRelationship(this.relationshipsOutgoing, fromSymbolId, edge);
    appendRelationship(this.relationshipsIncoming, toSymbolId, edge);
  }
  public getCallsFrom(symbolId: string): readonly CallEdge[] { return [...(this.outgoing.get(symbolId) ?? [])].sort(compareCalls); }
  public getCallersOf(symbolId: string): readonly CallEdge[] { return [...(this.incoming.get(symbolId) ?? [])].sort(compareCalls); }
  public getCalleesOf(symbolId: string): readonly SymbolRecord[] { return this.directSymbols(symbolId, 'callees', ['calls']); }
  public getCallers(symbolId: string): readonly SymbolRecord[] { return this.directSymbols(symbolId, 'callers', ['calls']); }
  public getImplementations(symbolId: string): readonly SymbolRecord[] { return this.directSymbols(symbolId, 'callers', ['implements']); }
  public getInheritance(symbolId: string): readonly SymbolRecord[] { return this.directSymbols(symbolId, 'callers', ['extends']); }

  /** Breadth-first symbol traversal; deterministic and cycle-safe. */
  public traverse(symbolId: string, options: GraphTraversalOptions = {}): readonly GraphTraversalResult[] {
    const requested = options.direction ?? 'callees';
    const direction = requested === 'dependents' ? 'callers' : requested === 'dependencies' ? 'callees' : requested;
    const depthLimit = Number.isFinite(options.maxDepth) ? Math.min(MAX_GRAPH_DEPTH, Math.max(0, Math.floor(options.maxDepth ?? 3))) : 3;
    const allowed = options.kinds ? new Set(options.kinds) : undefined;
    const visited = new Set([symbolId]);
    const queue: { id: string; depth: number }[] = [{ id: symbolId, depth: 0 }];
    const result: GraphTraversalResult[] = [];
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index]!;
      if (current.depth >= depthLimit) continue;
      const edges = direction === 'callers' ? [...(this.relationshipsIncoming.get(current.id) ?? [])]
        : direction === 'both' ? [...(this.relationshipsOutgoing.get(current.id) ?? []), ...(this.relationshipsIncoming.get(current.id) ?? [])]
          : [...(this.relationshipsOutgoing.get(current.id) ?? [])];
      edges.sort(compareSymbolEdges);
      for (const edge of edges) {
        if (allowed && !allowed.has(edge.kind)) continue;
        const nextId = direction === 'callers' || (direction === 'both' && edge.to === current.id) ? edge.from : edge.to;
        if (visited.has(nextId)) continue;
        visited.add(nextId);
        const symbol = this.symbols.get(nextId);
        if (!symbol) continue;
        const depth = current.depth + 1;
        result.push({ symbol, depth, relationship: edge.kind });
        if (result.length >= MAX_RETRIEVAL_RESULTS) break;
        queue.push({ id: nextId, depth });
      }
      if (result.length >= MAX_RETRIEVAL_RESULTS) break;
    }
    return result.sort((a, b) => a.depth - b.depth || a.symbol.id.localeCompare(b.symbol.id) || a.relationship.localeCompare(b.relationship));
  }

  public analyzeImpact(target: string, maxDepth = 5): ImpactAnalysisResult {
    const roots = this.symbols.has(target) ? [this.symbols.get(target)!] : [...this.symbols.values()].filter((symbol) => normalizePath(symbol.filePath) === normalizePath(target));
    const impacted = new Map<string, SymbolRecord>();
    for (const root of roots) for (const result of this.traverse(root.id, { direction: 'callers', maxDepth })) impacted.set(result.symbol.id, result.symbol);
    const affectedSymbols = [...impacted.values()].sort((a, b) => a.filePath.localeCompare(b.filePath) || a.location.startLine - b.location.startLine || a.id.localeCompare(b.id));
    const affectedFiles = [...new Set(affectedSymbols.map((symbol) => symbol.filePath))].sort();
    const tests = this.tests.filter((test) => test.targetSymbolIds.some((id) => impacted.has(id) || roots.some((root) => root.id === id)));
    const breaking = roots.filter((symbol) => symbol.exported || symbol.accessModifier === 'public' || symbol.accessModifier === 'protected');
    const riskLevel = breaking.length && affectedSymbols.length >= 3 ? 'high' : breaking.length || affectedSymbols.length >= 3 ? 'medium' : 'low';
    const likelyBreakingChanges = breaking.map((symbol) => `Changing public API ${symbol.qualifiedName} may affect ${affectedFiles.length} dependent file(s).`);
    const requiredTestAreas = [...new Set([...tests.map((test) => test.path), ...affectedSymbols.flatMap((symbol) => symbol.testRelationships.filter((related) => related.includes('/') || related.includes('\\')))])].sort();
    return { target, affectedSymbols, affectedFiles, riskLevel, likelyBreakingChanges, requiredTestAreas };
  }

  private directSymbols(symbolId: string, direction: 'callers' | 'callees', kinds: readonly GraphRelationshipKind[]): SymbolRecord[] {
    const edges = direction === 'callers' ? this.relationshipsIncoming.get(symbolId) ?? [] : this.relationshipsOutgoing.get(symbolId) ?? [];
    const ids = edges.filter((edge) => kinds.includes(edge.kind)).map((edge) => direction === 'callers' ? edge.from : edge.to);
    return [...new Set(ids)].flatMap((id) => { const symbol = this.symbols.get(id); return symbol ? [symbol] : []; }).sort((a, b) => a.id.localeCompare(b.id));
  }
}

function append(map: Map<string, CallEdge[]>, key: string, edge: CallEdge): boolean { const edges = map.get(key) ?? []; if (edges.some((current) => current.calleeSymbolId === edge.calleeSymbolId && current.location.path === edge.location.path && current.location.startLine === edge.location.startLine && current.calleeName === edge.calleeName)) return false; edges.push(edge); map.set(key, edges); return true; }
function appendRelationship(map: Map<string, SymbolEdge[]>, key: string, edge: SymbolEdge): void { const edges = map.get(key) ?? []; edges.push(edge); map.set(key, edges); }
function findContainingSymbol(symbols: readonly SymbolRecord[], line: number): SymbolRecord | undefined {
  let match: SymbolRecord | undefined;
  for (const symbol of symbols) {
    if (symbol.location.startLine > line || symbol.location.endLine < line) continue;
    if (!match || symbol.location.endLine - symbol.location.startLine < match.location.endLine - match.location.startLine) match = symbol;
  }
  return match;
}
function compareCalls(left: CallEdge, right: CallEdge): number { return left.location.path.localeCompare(right.location.path) || left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn || left.calleeName.localeCompare(right.calleeName); }
function compareSymbolEdges(left: SymbolEdge, right: SymbolEdge): number { return left.from.localeCompare(right.from) || left.to.localeCompare(right.to) || left.kind.localeCompare(right.kind); }
