import type { IntentType, IntentUsageMetrics, LocalMetricsSnapshot, TokenSavingsReport } from '../types';

export const INTENTS: readonly IntentType[] = ['understand_project', 'plan_feature', 'implement_feature', 'diagnose_bug', 'refactor', 'write_tests', 'review_change', 'general_question'];

export function calculateTokenSavings(baselineTokens: number, optimizedTokens: number): { tokensSaved: number; savingsPercent: number } {
  const baseline = safeCount(baselineTokens);
  const optimized = safeCount(optimizedTokens);
  const tokensSaved = baseline - optimized;
  return { tokensSaved, savingsPercent: baseline === 0 ? 0 : tokensSaved / baseline * 100 };
}

export function createEmptyMetrics(now = new Date().toISOString()): LocalMetricsSnapshot {
  const requestsByIntent = Object.fromEntries(INTENTS.map((intent) => [intent, emptyIntentMetrics()])) as Record<IntentType, IntentUsageMetrics>;
  return {
    schemaVersion: 2, updatedAt: now, requestsByIntent, toolCalls: 0, toolResultTokens: 0, returnedTokensMeasured: false, measuredResponseCount: 0,
    mcpResponseCount: 0, mcpResponseDurationMs: 0, toolCallsByName: {},
    toolExecutions: [],
    cacheHits: 0, cacheMisses: 0, indexingRuns: 0, indexingDurationMs: 0, indexSizeBytes: 0,
    retrievalCount: 0, retrievalLatencyMs: 0, acceptedSuggestions: 0, rejectedSuggestions: 0,
    userEditsAfterSuggestion: 0, compileSuccesses: 0, compileFailures: 0, testSuccesses: 0,
    testFailures: 0, architectureViolations: 0
  };
}

export function createTokenSavingsReport(metrics: LocalMetricsSnapshot, generatedAt = new Date().toISOString()): TokenSavingsReport {
  const byIntent = Object.fromEntries(INTENTS.map((intent) => {
    const value = metrics.requestsByIntent[intent] ?? emptyIntentMetrics();
    const measured = value.comparableRequests;
    return [intent, {
      requests: value.requests,
      measuredRequests: measured,
      ...(measured ? {
        baselineTokens: value.comparableBaselineTokens,
        optimizedTokens: value.comparableOptimizedTokens,
        tokensSaved: value.comparableTokensSaved,
        savingsPercent: value.comparableTokensSaved / value.comparableBaselineTokens * 100
      } : {})
    }];
  })) as TokenSavingsReport['savingsByIntent'];
  const totalRequests = INTENTS.reduce((sum, intent) => sum + metrics.requestsByIntent[intent].requests, 0);
  const measuredBaselineRequests = INTENTS.reduce((sum, intent) => sum + byIntent[intent].measuredRequests, 0);
  const baselineTotal = INTENTS.reduce((sum, intent) => sum + metrics.requestsByIntent[intent].comparableBaselineTokens, 0);
  const optimizedTotal = INTENTS.reduce((sum, intent) => sum + metrics.requestsByIntent[intent].comparableOptimizedTokens, 0);
  const cacheRequests = metrics.cacheHits + metrics.cacheMisses;
  return {
    generatedAt, totalRequests,
    ...(measuredBaselineRequests ? {
      averageBaselineTokens: baselineTotal / measuredBaselineRequests,
      averageOptimizedTokens: optimizedTotal / measuredBaselineRequests,
      totalTokensSaved: baselineTotal - optimizedTotal,
      averageSavingsPercent: baselineTotal > 0 ? (baselineTotal - optimizedTotal) / baselineTotal * 100 : 0
    } : {}),
    savingsByIntent: byIntent,
    toolCalls: metrics.toolCalls, toolResultTokens: metrics.toolResultTokens, toolCallsByName: { ...metrics.toolCallsByName },
    measuredBaselineRequests,
    ...(metrics.returnedTokensMeasured ? { estimatedReturnedTokens: safeCount(metrics.toolResultTokens) } : {}),
    ...(metrics.measuredResponseCount !== undefined ? { measuredResponses: metrics.measuredResponseCount } : {}),
    ...(metrics.mcpResponseCount ? { averageResponseDurationMs: metrics.mcpResponseDurationMs / metrics.mcpResponseCount } : {}),
    recentExecutions: [...metrics.toolExecutions].slice(-10).reverse(),
    cacheHits: metrics.cacheHits, cacheMisses: metrics.cacheMisses, cacheHitRate: cacheRequests ? metrics.cacheHits / cacheRequests : 0,
    indexingRuns: metrics.indexingRuns, averageIndexingDurationMs: metrics.indexingRuns ? metrics.indexingDurationMs / metrics.indexingRuns : 0,
    indexSizeBytes: metrics.indexSizeBytes, retrievalCount: metrics.retrievalCount,
    averageRetrievalLatencyMs: metrics.retrievalCount ? metrics.retrievalLatencyMs / metrics.retrievalCount : 0,
    acceptedSuggestions: metrics.acceptedSuggestions, rejectedSuggestions: metrics.rejectedSuggestions,
    userEditsAfterSuggestion: metrics.userEditsAfterSuggestion, compileSuccesses: metrics.compileSuccesses,
    compileFailures: metrics.compileFailures, testSuccesses: metrics.testSuccesses,
    testFailures: metrics.testFailures, architectureViolations: metrics.architectureViolations
  };
}

export function formatTokenSavingsReport(report: TokenSavingsReport): string {
  const returnedTokens = report.estimatedReturnedTokens === undefined ? 'Not measured'
    : `${report.estimatedReturnedTokens}${report.measuredResponses !== undefined ? ` (${report.measuredResponses} measured responses)` : ''}`;
  const lines = [
    'CONTEXT PROVIDER TOKEN SAVINGS REPORT',
    `Tool calls: ${report.toolCalls}`,
    `Estimated returned tokens: ${returnedTokens}`,
    `Average completed response time: ${report.averageResponseDurationMs !== undefined ? `${round(report.averageResponseDurationMs)} ms` : 'Not measured'}`,
    `Comparable baseline requests: ${report.measuredBaselineRequests > 0 ? report.measuredBaselineRequests : 'Not measured'}`,
    `Estimated savings: ${report.measuredBaselineRequests ? `${report.totalTokensSaved ?? 0} tokens (${(report.averageSavingsPercent ?? 0).toFixed(1)}%)` : 'Not available'}`,
    'Estimates use the complete serialized ContextProvider JSON-RPC response and do not include Copilot conversation or model usage.'
  ];
  lines.push(...Object.entries(report.toolCallsByName).sort(([left], [right]) => left.localeCompare(right)).map(([name, count]) => `- ${name}: ${count}`));
  if (report.cacheHits + report.cacheMisses) lines.push(`Cache hit rate: ${(report.cacheHitRate * 100).toFixed(1)}% (${report.cacheHits} hits / ${report.cacheMisses} misses)`);
  else lines.push('Cache hit rate: Not measured');
  return lines.join('\n');
}

export function metricsToCsv(report: TokenSavingsReport): string {
  const rows: string[][] = [['metric', 'name', 'value']];
  for (const [name, value] of Object.entries(report)) {
    if (name === 'savingsByIntent' || name === 'toolCallsByName') continue;
    if (value === undefined) continue;
    rows.push(['summary', name, String(value)]);
  }
  for (const intent of INTENTS) rows.push(['intent', intent, JSON.stringify(report.savingsByIntent[intent])]);
  for (const [name, count] of Object.entries(report.toolCallsByName).sort(([left], [right]) => left.localeCompare(right))) rows.push(['tool', name, String(count)]);
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
}

function emptyIntentMetrics(): IntentUsageMetrics {
  return {
    requests: 0, measuredRequests: 0, baselineTokens: 0, optimizedTokens: 0, tokensSaved: 0, savingsPercentTotal: 0,
    comparableRequests: 0, comparableBaselineTokens: 0, comparableOptimizedTokens: 0, comparableTokensSaved: 0
  };
}
function safeCount(value: number): number { return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0; }
function round(value: number): number { return Math.round(value); }
function csvCell(value: string): string { return `"${value.replace(/"/g, '""')}"`; }
