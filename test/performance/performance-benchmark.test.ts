import { describe, expect, it } from 'vitest';
import { formatPerformanceBenchmark, runPerformanceBenchmarks } from '../../src/performance/performance-benchmark';

describe('performance benchmark fixtures', () => {
  it('covers repository sizes, large and small files, deep graphs, rapid changes, and unchanged updates', async () => {
    const results = await runPerformanceBenchmarks();
    const scenarios = new Map(results.map((result) => [result.scenario, result]));
    expect(scenarios.get('100 files')?.fileCount).toBe(100);
    expect(scenarios.get('1,000 files')?.fileCount).toBe(1_000);
    expect(scenarios.get('large single file')?.largeFileBytes).toBe(5 * 1024 * 1024);
    expect(scenarios.get('many small files')?.fileCount).toBe(2_000);
    expect(scenarios.get('deep dependency graph')?.fileCount).toBe(10_000);
    expect(scenarios.get('rapid file changes')).toMatchObject({ fileCount: 100, rapidChangeBatchCount: 1 });
    for (const result of results.filter((item) => item.scenario !== 'rapid file changes' && item.scenario !== 'deep dependency graph')) {
      expect(result.incrementalAnalyzedFiles).toBe(0);
      expect(result.unchangedFiles).toBe(result.fileCount);
    }
    expect(formatPerformanceBenchmark(results)).toContain('Rapid-change ms');
  }, 180_000);
});
