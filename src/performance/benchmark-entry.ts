import { formatPerformanceBenchmark, runPerformanceBenchmarks } from './performance-benchmark';

runPerformanceBenchmarks().then((results) => {
  process.stdout.write(`${formatPerformanceBenchmark(results)}\n`);
}).catch((error: unknown) => {
  process.stderr.write(`Performance benchmark failed: ${error instanceof Error ? error.name : 'UnknownError'}\n`);
  process.exitCode = 1;
});
