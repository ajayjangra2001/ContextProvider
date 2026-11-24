import type { IntentType, TokenSavingsReport } from '../types';
import type { MetricEvent } from './local-metrics-store';
import { LocalMetricsStore } from './local-metrics-store';

/** Opt-out aware facade. It never accepts prompts, source text, file paths, or embedding values. */
export class TelemetryService {
  public constructor(private readonly store: LocalMetricsStore, private readonly isEnabled: () => boolean = () => true) {}

  public initialize(): Promise<void> { return this.store.initialize(); }
  public record(event: MetricEvent): Promise<void> { return this.isEnabled() ? this.store.record(event) : Promise.resolve(); }
  public async getReport(): Promise<TokenSavingsReport> { return this.store.getReport(); }
  public exportJson(): Promise<string> { return this.store.exportJson(); }
  public exportCsv(): Promise<string> { return this.store.exportCsv(); }
  public clear(): Promise<void> { return this.store.clear(); }

  public recordRequest(intent: IntentType, baselineTokens: number, optimizedTokens: number): Promise<void> {
    return this.record({ type: 'request', intent, baselineTokens, optimizedTokens });
  }
  public recordIntentRequest(intent: IntentType): Promise<void> { return this.record({ type: 'intent-request', intent }); }
  public recordToolCall(name: string, resultTokens: number, intent?: IntentType, latencyMs?: number): Promise<void> { return this.record({ type: 'tool', name, resultTokens, ...(intent ? { intent } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}) }); }
  public recordCacheResult(hit: boolean): Promise<void> { return this.record({ type: 'cache', hit }); }
  public recordIndexing(durationMs: number, indexSizeBytes: number): Promise<void> { return this.record({ type: 'indexing', durationMs, indexSizeBytes }); }
  public recordRetrieval(latencyMs: number): Promise<void> { return this.record({ type: 'retrieval', latencyMs }); }
  public recordSuggestion(outcome: 'accepted' | 'rejected' | 'edited'): Promise<void> { return this.record({ type: 'suggestion', outcome }); }
  public recordCompile(success: boolean): Promise<void> { return this.record({ type: 'compile', success }); }
  public recordTest(success: boolean): Promise<void> { return this.record({ type: 'test', success }); }
  public recordArchitectureViolations(violations: number): Promise<void> { return this.record({ type: 'architecture', violations }); }
}
