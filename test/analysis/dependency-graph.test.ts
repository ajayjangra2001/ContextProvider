import { describe, expect, it } from 'vitest';
import { DependencyGraph } from '../../src/analysis/dependency-graph';
import type { DependencyEdge } from '../../src/types';

const edge = (fromPath: string, toPath: string): DependencyEdge => ({ fromPath, toPath, kind: 'import', symbolNames: [] });
describe('DependencyGraph', () => {
  it('traverses breadth first in deterministic order and honors depth', () => {
    const graph = new DependencyGraph([edge('a.ts', 'c.ts'), edge('a.ts', 'b.ts'), edge('b.ts', 'd.ts'), edge('c.ts', 'e.ts')]);
    expect(graph.traverse('a.ts', 'dependencies', 1).map((item) => item.filePath)).toEqual(['b.ts', 'c.ts']);
    expect(graph.traverse('a.ts', 'dependencies', 2).map((item) => item.filePath)).toEqual(['b.ts', 'c.ts', 'd.ts', 'e.ts']);
  });
  it('protects traversal and cycle detection against dependency cycles', () => {
    const graph = new DependencyGraph([edge('a.ts', 'b.ts'), edge('b.ts', 'c.ts'), edge('c.ts', 'a.ts')]);
    expect(graph.traverse('a.ts', 'both', 10)).toHaveLength(2);
    expect(graph.findCycles()).toEqual([['a.ts', 'b.ts', 'c.ts']]);
  });
  it('uses bounded iterative cycle analysis for deep graphs', () => {
    const graph = new DependencyGraph(Array.from({ length: 8_000 }, (_, index) => edge(`file-${index}.ts`, `file-${index + 1}.ts`)));
    expect(graph.findCycles()).toEqual([]);
    expect(graph.traverse('file-0.ts', 'dependencies', Number.MAX_SAFE_INTEGER)).toHaveLength(64);
  });
  it('caps traversal results for wide graphs', () => {
    const graph = new DependencyGraph(Array.from({ length: 250 }, (_, index) => edge('root.ts', `file-${index}.ts`)));
    expect(graph.traverse('root.ts', 'dependencies', 1)).toHaveLength(100);
  });
});
