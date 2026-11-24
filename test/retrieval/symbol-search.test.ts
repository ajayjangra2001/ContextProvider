import { describe, expect, it } from 'vitest';
import type { SymbolRecord } from '../../src/types';
import { SymbolSearch } from '../../src/retrieval/symbol-search';

const records: SymbolRecord[] = [
  { id: 's1', filePath: 'src/core/cache.ts', name: 'ContextCache', qualifiedName: 'core.ContextCache', kind: 'class', languageId: 'typescript', location: { path: 'src/core/cache.ts', startLine: 4, startColumn: 0, endLine: 30, endColumn: 1 }, exported: true, accessModifier: 'public', decorators: [], dependencies: [], testRelationships: [] },
  { id: 's2', filePath: 'test/cache.test.ts', name: 'CacheTest', qualifiedName: 'CacheTest', kind: 'class', languageId: 'typescript', location: { path: 'test/cache.test.ts', startLine: 1, startColumn: 0, endLine: 4, endColumn: 1 }, exported: false, accessModifier: 'private', decorators: [], dependencies: [], testRelationships: [] }
];
describe('SymbolSearch', () => {
  it('returns stable IDs and applies language, path, kind, layer, and visibility filters', () => {
    const results = new SymbolSearch().search('ContextCache', records, { languageIds: ['typescript'], paths: ['src/'], kinds: ['class'], layer: 'core', visibility: 'public' });
    expect(results).toHaveLength(1);
    expect(results[0]?.evidence[0]).toMatchObject({ symbolId: 's1', path: 'src/core/cache.ts', startLine: 4 });
  });
  it('supports fuzzy names', () => { expect(new SymbolSearch().search('ContextCach', records)[0]?.evidence[0]?.symbolId).toBe('s1'); });
});
