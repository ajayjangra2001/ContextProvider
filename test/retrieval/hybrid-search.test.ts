import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextCache } from '../../src/retrieval/context-cache';
import { HybridSearch } from '../../src/retrieval/hybrid-search';
import { SemanticSearch, type EmbeddingProvider } from '../../src/retrieval/semantic-search';
import type { RetrievalResult } from '../../src/types';

let temp: string | undefined;
afterEach(async () => { if (temp) await rm(temp, { recursive: true, force: true }); temp = undefined; });

describe('hybrid retrieval', () => {
  it('uses a mock embedding provider and preserves chunk locations', async () => {
    const provider: EmbeddingProvider = { embed: vi.fn(async (text) => text.toLowerCase().includes('needle') ? [1, 0] : [0, 1]) };
    const search = new SemanticSearch(undefined, { embeddingProvider: provider, chunkSize: 50 });
    const results = await search.search('needle', [{ id: 'doc', path: 'src/a.ts', content: 'first line\nneedle appears here', symbolId: 'sym-a', startLine: 10 }]);
    expect(results[0]?.evidence[0]).toMatchObject({ path: 'src/a.ts', symbolId: 'sym-a', startLine: 10, endLine: 11 });
    expect(provider.embed).toHaveBeenCalled();
  });
  it('persists newly computed chunk embeddings as one bounded cache write', async () => {
    const cache = new ContextCache();
    const persistEmbeddings = vi.spyOn(cache, 'setEmbeddings');
    const provider: EmbeddingProvider = { embed: async () => [1, 0] };
    const search = new SemanticSearch(cache, { embeddingProvider: provider, chunkSize: 100 });
    await search.search('needle', [{ id: 'doc', path: 'src/a.ts', content: `${'line\n'.repeat(50)}needle` }]);
    expect(persistEmbeddings).toHaveBeenCalledTimes(1);
    expect(persistEmbeddings.mock.calls[0]?.[0].length).toBeGreaterThan(1);
  });

  it('fuses channels and deduplicates the same evidence', async () => {
    const hybrid = new HybridSearch();
    const result = await hybrid.search({
      query: { text: 'cache lookup', limit: 10 },
      documents: [{ id: 'text-1', path: 'src/cache.ts', content: 'cache lookup stores values', startLine: 2 }],
      symbols: [],
      semanticSources: [{ id: 'chunk-1', path: 'src/cache.ts', content: 'cache lookup stores values', startLine: 2 }]
    });
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.evidence).toHaveLength(1);
    expect(result.summary).toContain('Found 1');
  });

  it('caches query results and invalidates entries tied to changed paths', async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-cache-'));
    const cache = new ContextCache({ filePath: path.join(temp, 'cache.json') });
    const result: RetrievalResult = { results: [{ id: 'x', content: 'snippet', evidence: [{ path: 'src/a.ts', evidenceType: 'source' }], relevanceScore: 1, sourceKind: 'source', tokenEstimate: 2 }], summary: 'one', nextBestActions: [] };
    await cache.set('query', result);
    expect(await cache.get('query')).toBeDefined();
    await cache.invalidatePaths(['src/a.ts']);
    expect(await cache.get('query')).toBeUndefined();
  });

  it('returns structured empty results', async () => {
    const result = await new HybridSearch().search({ query: { text: 'unknown' }, documents: [], symbols: [] });
    expect(result).toMatchObject({ results: [], summary: expect.stringContaining('No local results'), nextBestActions: expect.any(Array) });
  });
});
