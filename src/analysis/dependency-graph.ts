import type { DependencyEdge, FileGraphTraversalResult, FileRecord, ImportRecord, ReferenceRecord, SymbolRecord } from '../types';
import { normalizePath } from '../utils/paths';
import { MAX_GRAPH_DEPTH, MAX_RETRIEVAL_RESULTS } from '../constants';

const MAX_GRAPH_VERTICES = 100_000;
const MAX_GRAPH_EDGES = 200_000;

/** In-memory deterministic index over file dependency edges. */
export class DependencyGraph {
  private readonly edges = new Map<string, DependencyEdge>();
  private readonly outgoing = new Map<string, Set<string>>();
  private readonly incoming = new Map<string, Set<string>>();
  private readonly vertices = new Set<string>();

  public constructor(edges: readonly DependencyEdge[] = []) {
    for (const edge of edges) this.addEdge(edge);
  }

  /** Builds file dependencies from analyzer edges, imports, and resolved symbol references. */
  public static fromIndex(input: { readonly edges?: readonly DependencyEdge[]; readonly imports?: readonly ImportRecord[]; readonly symbols?: readonly SymbolRecord[]; readonly references?: readonly ReferenceRecord[]; readonly files?: readonly FileRecord[] }): DependencyGraph {
    const graph = new DependencyGraph(input.edges ?? []);
    const knownFiles = new Map<string, string>();
    for (const file of input.files ?? []) {
      knownFiles.set(normalizePath(file.path), file.workspaceRelativePath || file.path);
      knownFiles.set(normalizePath(file.workspaceRelativePath || file.path), file.workspaceRelativePath || file.path);
      knownFiles.set(normalizePath(file.absolutePath), file.workspaceRelativePath || file.path);
    }
    for (const record of input.imports ?? []) {
      if (!record.resolvedPath) continue;
      const target = knownFiles.get(normalizePath(record.resolvedPath)) ?? record.resolvedPath;
      graph.addEdge({ fromPath: record.sourcePath, toPath: target, kind: record.form === 're-export' ? 're-export' : 'import', symbolNames: [...record.importedNames] });
    }
    const symbolsById = new Map((input.symbols ?? []).map((symbol) => [symbol.id, symbol]));
    for (const reference of input.references ?? []) {
      if (!reference.resolvedSymbolId) continue;
      const target = symbolsById.get(reference.resolvedSymbolId);
      if (!target) continue;
      graph.addEdge({ fromPath: reference.sourcePath, toPath: target.filePath, kind: reference.kind === 'import' ? 'import' : 'project', symbolNames: [reference.targetName] });
    }
    return graph;
  }

  public addEdge(edge: DependencyEdge): void {
    const fromPath = normalizePath(edge.fromPath); const toPath = normalizePath(edge.toPath);
    const normalized = { ...edge, fromPath, toPath, symbolNames: [...edge.symbolNames] };
    const key = `${fromPath}\0${toPath}\0${edge.kind}`;
    const isNew = !this.edges.has(key);
    const newVertices = Number(!this.vertices.has(fromPath)) + Number(!this.vertices.has(toPath));
    if ((isNew && this.edges.size >= MAX_GRAPH_EDGES) || this.vertices.size + newVertices > MAX_GRAPH_VERTICES) return;
    this.edges.set(key, normalized);
    this.vertices.add(fromPath); this.vertices.add(toPath);
    addToAdjacency(this.outgoing, fromPath, toPath);
    addToAdjacency(this.incoming, toPath, fromPath);
  }

  public addEdges(edges: readonly DependencyEdge[]): void {
    for (const edge of edges) this.addEdge(edge);
  }

  /** Removes all incoming and outgoing edges for a deleted file. */
  public removeFile(filePath: string): void {
    const normalized = normalizePath(filePath);
    for (const key of [...this.edges.keys()]) {
      const edge = this.edges.get(key);
      if (edge?.fromPath === normalized || edge?.toPath === normalized) this.edges.delete(key);
    }
    this.outgoing.delete(normalized);
    this.incoming.delete(normalized);
    this.vertices.delete(normalized);
    for (const targets of this.outgoing.values()) targets.delete(normalized);
    for (const sources of this.incoming.values()) sources.delete(normalized);
  }

  public getDependencies(filePath: string): readonly string[] {
    return [...(this.outgoing.get(normalizePath(filePath)) ?? [])].sort();
  }

  public getDependents(filePath: string): readonly string[] {
    return [...(this.incoming.get(normalizePath(filePath)) ?? [])].sort();
  }

  public getEdges(): readonly DependencyEdge[] {
    return [...this.edges.values()].sort((left, right) => compareEdges(left, right));
  }

  /** Deterministic breadth-first file traversal. Results exclude the start vertex. */
  public traverse(startPath: string, direction: 'dependencies' | 'dependents' | 'both' = 'both', maxDepth = 3): readonly FileGraphTraversalResult[] {
    const start = normalizePath(startPath);
    const depthLimit = Number.isFinite(maxDepth) ? Math.min(MAX_GRAPH_DEPTH, Math.max(0, Math.floor(maxDepth))) : 3;
    const visited = new Set([start]);
    const queue: { filePath: string; depth: number }[] = [{ filePath: start, depth: 0 }];
    const result: FileGraphTraversalResult[] = [];
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index]!;
      if (current.depth >= depthLimit) continue;
      const neighbors = new Set<string>();
      if (direction !== 'dependents') for (const item of this.getDependencies(current.filePath)) neighbors.add(item);
      if (direction !== 'dependencies') for (const item of this.getDependents(current.filePath)) neighbors.add(item);
      for (const filePath of [...neighbors].sort()) {
        if (visited.has(filePath)) continue;
        visited.add(filePath);
        const depth = current.depth + 1;
        result.push({ filePath, depth });
        if (result.length >= MAX_RETRIEVAL_RESULTS) break;
        queue.push({ filePath, depth });
      }
      if (result.length >= MAX_RETRIEVAL_RESULTS) break;
    }
    return result.sort((a, b) => a.depth - b.depth || a.filePath.localeCompare(b.filePath));
  }

  /** Returns strongly connected dependency components, including self-cycles. */
  public findCycles(): readonly (readonly string[])[] {
    const vertices = new Set<string>();
    for (const edge of this.edges.values()) {
      vertices.add(edge.fromPath);
      vertices.add(edge.toPath);
    }
    const visited = new Set<string>();
    const order: string[] = [];
    for (const start of [...vertices].sort()) {
      if (visited.has(start)) continue;
      visited.add(start);
      const stack: { readonly vertex: string; readonly neighbors: readonly string[]; index: number }[] = [{ vertex: start, neighbors: this.getDependencies(start), index: 0 }];
      while (stack.length) {
        const frame = stack.at(-1)!;
        const next = frame.neighbors[frame.index++];
        if (next !== undefined) {
          if (visited.has(next)) continue;
          visited.add(next);
          stack.push({ vertex: next, neighbors: this.getDependencies(next), index: 0 });
        } else {
          order.push(frame.vertex);
          stack.pop();
        }
      }
    }
    const visitedReverse = new Set<string>();
    const components: string[][] = [];
    for (const start of order.reverse()) {
      if (visitedReverse.has(start)) continue;
      const component: string[] = [];
      const stack = [start];
      visitedReverse.add(start);
      while (stack.length) {
        const vertex = stack.pop()!;
        component.push(vertex);
        for (const neighbor of [...(this.incoming.get(vertex) ?? [])].sort()) {
          if (!visitedReverse.has(neighbor)) { visitedReverse.add(neighbor); stack.push(neighbor); }
        }
      }
      if (component.length > 1 || this.getDependencies(start).includes(start)) components.push(component.sort());
    }
    return components.sort((left, right) => left[0]?.localeCompare(right[0] ?? '') ?? 0);
  }
}

function addToAdjacency(map: Map<string, Set<string>>, from: string, to: string): void {
  const targets = map.get(from) ?? new Set<string>();
  targets.add(to);
  map.set(from, targets);
}

function compareEdges(left: DependencyEdge, right: DependencyEdge): number {
  return left.fromPath.localeCompare(right.fromPath) || left.toPath.localeCompare(right.toPath) || left.kind.localeCompare(right.kind);
}
