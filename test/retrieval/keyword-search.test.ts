import { describe, expect, it } from 'vitest';
import { KeywordSearch } from '../../src/retrieval/keyword-search';

describe('KeywordSearch', () => {
  it('ranks exact names and phrases above weaker fuzzy matches with evidence', () => {
    const search = new KeywordSearch();
    const results = search.search('cache invalidation', [
      { id: 'a', path: 'src/cache.ts', name: 'cache invalidation', content: 'Cache invalidation clears cached query results when a file changes.' },
      { id: 'b', path: 'docs/cache.md', content: 'A cacher may store old output.' }
    ]);
    expect(results[0]?.id).toBe('a');
    expect(results[0]?.evidence[0]).toMatchObject({ path: 'src/cache.ts', evidenceType: 'source' });
  });
  it('returns no results for an empty query', () => { expect(new KeywordSearch().search('  ', [])).toEqual([]); });
  it('applies path filters at directory boundaries', () => {
    const results = new KeywordSearch().search({ text: 'cache', paths: ['src/cache'] }, [
      { id: 'inside', path: 'src/cache/store.ts', content: 'cache store' },
      { id: 'exact', path: 'src/cache', content: 'cache directory' },
      { id: 'sibling', path: 'src/cache-old/store.ts', content: 'cache store' }
    ]);
    expect(results.map((result) => result.id).sort()).toEqual(['exact', 'inside']);
  });
});
