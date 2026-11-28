import { describe, expect, it } from 'vitest';
import { calculateTokenSavings, createEmptyMetrics, createTokenSavingsReport, formatTokenSavingsReport } from '../../src/telemetry/token-usage-tracker';

describe('token usage tracker', () => {
  it('calculates tokens saved and percentage with zero baseline protection', () => {
    expect(calculateTokenSavings(1_000, 650)).toEqual({ tokensSaved: 350, savingsPercent: 35 });
    expect(calculateTokenSavings(0, 50)).toEqual({ tokensSaved: -50, savingsPercent: 0 });
  });

  it('aggregates averages, savings by intent, and cache effectiveness accurately', () => {
    const empty = createEmptyMetrics('fixed');
    const metrics = {
      ...empty,
      requestsByIntent: {
        ...empty.requestsByIntent,
        understand_project: {
          requests: 2, measuredRequests: 2, baselineTokens: 1_000, optimizedTokens: 600, tokensSaved: 400, savingsPercentTotal: 40 + 40,
          comparableRequests: 2, comparableBaselineTokens: 1_000, comparableOptimizedTokens: 600, comparableTokensSaved: 400
        }
      },
      cacheHits: 3, cacheMisses: 1, toolCalls: 2, toolResultTokens: 120,
      toolCallsByName: { search_code: 2 }, indexingRuns: 2, indexingDurationMs: 3_000, indexSizeBytes: 4_000,
      toolExecutions: [
        { requestId: 'r1', executionId: 'e1', serverSessionId: 's1', toolName: 'search_code', status: 'success', estimatedTokens: 50, durationMs: 20 },
        { requestId: 'r2', executionId: 'e2', serverSessionId: 's1', toolName: 'search_code', status: 'failed', estimatedTokens: 70 }
      ],
      retrievalCount: 2, retrievalLatencyMs: 100, acceptedSuggestions: 1, rejectedSuggestions: 1,
      userEditsAfterSuggestion: 1, compileSuccesses: 1, testSuccesses: 1, architectureViolations: 2
    };
    const report = createTokenSavingsReport(metrics, 'report-time');
    expect(report).toMatchObject({ generatedAt: 'report-time', totalRequests: 2, averageBaselineTokens: 500, averageOptimizedTokens: 300, totalTokensSaved: 400, averageSavingsPercent: 40, cacheHitRate: 0.75, averageIndexingDurationMs: 1_500, averageRetrievalLatencyMs: 50, toolCalls: 2, estimatedReturnedTokens: 120, measuredDurationCount: 1, durationCoverageTotal: 2, architectureViolations: 2 });
    expect(report.savingsByIntent.understand_project.savingsPercent).toBe(40);
    expect(formatTokenSavingsReport(report)).toContain('400');
  });

  it('does not present zero-baseline requests as measured savings and weights percentages by baseline tokens', () => {
    const empty = createEmptyMetrics('fixed');
    const zeroBaseline = {
      ...empty,
      requestsByIntent: {
        ...empty.requestsByIntent,
        general_question: { ...empty.requestsByIntent.general_question, requests: 1 }
      }
    };
    const unavailable = createTokenSavingsReport(zeroBaseline, 'report-time');
    expect(unavailable.measuredBaselineRequests).toBe(0);
    expect(unavailable.averageBaselineTokens).toBeUndefined();
    expect(unavailable.totalTokensSaved).toBeUndefined();
    expect(unavailable.savingsByIntent.general_question.tokensSaved).toBeUndefined();
    expect(formatTokenSavingsReport(unavailable)).toContain('Estimated savings: Not available');
    expect(formatTokenSavingsReport(unavailable)).toContain('No benchmark imported');
    expect(formatTokenSavingsReport(unavailable)).toContain('Not applicable (no cache instrumentation)');

    const comparable = {
      ...empty,
      requestsByIntent: {
        ...empty.requestsByIntent,
        general_question: {
          ...empty.requestsByIntent.general_question,
          requests: 2,
          measuredRequests: 2,
          baselineTokens: 1_000,
          optimizedTokens: 950,
          tokensSaved: 50,
          comparableRequests: 2,
          comparableBaselineTokens: 1_000,
          comparableOptimizedTokens: 950,
          comparableTokensSaved: 50
        }
      }
    };
    expect(createTokenSavingsReport(comparable).averageSavingsPercent).toBe(5);
  });
});
