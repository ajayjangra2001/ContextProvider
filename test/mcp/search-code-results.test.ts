import { describe, expect, it } from 'vitest';
import { emptyIndex } from '../../src/indexing/index-serializer';
import { buildSearchCodeResponse } from '../../src/mcp/search-code-results';
import { SearchCodeInputSchema } from '../../src/mcp/tool-schemas';
import type { SymbolRecord } from '../../src/types';

function symbol(id: string, filePath: string): SymbolRecord {
  return {
    id,
    filePath,
    name: 'createCache',
    qualifiedName: 'cache.createCache',
    kind: 'function',
    languageId: 'typescript',
    location: { path: filePath, startLine: 3, startColumn: 0, endLine: 5, endColumn: 1 },
    signature: 'export function createCache(): Cache',
    exported: true,
    decorators: [],
    dependencies: [],
    testRelationships: []
  };
}

describe('bounded search_code output', () => {
  it('deduplicates results by symbol and returns compact navigation metadata', async () => {
    const snapshot = emptyIndex();
    snapshot.symbols = {
      a: symbol('a', 'src/cache.ts'),
      duplicate: symbol('a', 'src/cache.ts'),
      c: symbol('c', 'src/other.ts')
    };
    const input = SearchCodeInputSchema.parse({ query: 'cache', limit: 2 });
    const response = await buildSearchCodeResponse(snapshot, input);
    const results = response.data.results as Record<string, unknown>[];
    expect(results).toHaveLength(2);
    expect(new Set(results.map((result) => result.path)).size).toBe(2);
    expect(results[0]).toHaveProperty('symbol');
    expect(results[0]).toHaveProperty('signature');
    expect(results[0]).toHaveProperty('matchReason');
    expect(results[0]).toHaveProperty('evidenceIndex');
    expect(JSON.stringify(response)).not.toContain('dependencies');
  });
});
