import type { BenchmarkComparison, ConsentState, ContextPack, IndexStatus, TokenSavingsReport, ValidationReport } from '../types';
import { estimateTokens } from '../utils/tokens';

export interface ContextPreviewState {
  readonly kind?: 'context-pack' | 'tool-response';
  readonly generatedAt?: string;
  readonly summary: string;
  readonly content: string;
  readonly intent: ContextPack['intent'];
  readonly estimatedTokens?: number;
  readonly previewExcerptTokens?: number;
  readonly evidence: ContextPack['evidence'];
  readonly toolName?: string;
  readonly requestId?: string;
  readonly executionId?: string;
  readonly protocolRequestId?: string;
  readonly serverSessionId?: string;
  readonly returnedTokens?: number;
  readonly activityCorrelation?: 'same-execution' | 'different-execution' | 'unknown';
  readonly indexRevisionCorrelation?: 'same-revision' | 'different-revision' | 'unknown';
  readonly responseBytes?: number;
  readonly estimator?: string;
  readonly resultCount?: number;
  readonly indexRevision?: string;
  readonly truncated?: boolean;
  readonly freshness?: 'fresh' | 'stale' | 'unknown';
}

export interface PanelState {
  readonly consent: ConsentState;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly index: IndexStatus;
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly lastIndexedAt?: string;
  readonly health: 'healthy' | 'empty' | 'indexing' | 'error' | 'consent-required' | 'paused';
  readonly preview?: ContextPreviewState;
  readonly setupStatus?: CopilotSetupStatus;
  readonly validationReport?: ValidationReport;
  readonly telemetryReport?: TokenSavingsReport;
  readonly benchmarkComparison?: BenchmarkComparison | null;
}

export interface CopilotSetupStatus {
  readonly state: 'configured' | 'requires-approval' | 'blocked' | 'failed';
  readonly message: string;
  readonly target?: string;
  readonly action?: 'configure' | 'remove';
  readonly updatedAt?: string;
}

export function indexHealth(status: IndexStatus, consent: ConsentState, paused: boolean): PanelState['health'] {
  if (consent !== 'workspace' && consent !== 'global') return 'consent-required';
  if (paused) return 'paused';
  if (status.state === 'error') return 'error';
  if (status.state === 'indexing') return 'indexing';
  if (status.state !== 'ready' || status.indexedFiles === 0) return 'empty';
  return 'healthy';
}

export interface ContextPreviewFilters {
  readonly architecture: boolean;
  readonly dependencies: boolean;
  readonly tests: boolean;
  readonly documentation: boolean;
  readonly gitHistory: boolean;
}

export function createContextPreview(pack: ContextPack, filters: ContextPreviewFilters): ContextPreviewState {
  const visible = pack.evidence.filter((item) => {
    const filter = item.evidenceType === 'architecture' ? 'architecture'
      : item.evidenceType === 'dependency' ? 'dependencies'
      : item.evidenceType === 'test' ? 'tests'
      : item.evidenceType === 'documentation' ? 'documentation'
      : item.evidenceType === 'history' ? 'gitHistory' : undefined;
    return filter === undefined || filters[filter];
  });
  const lines = [
    `Task: ${pack.task}`, `Intent: ${pack.intent}`,
    ...(filters.architecture ? [`Architecture: ${pack.architectureSummary}`, ...pack.constraints.map((item) => `Constraint: ${item}`)] : []),
    ...pack.reusableComponents.map((item) => `Reusable: ${item}`),
    ...pack.relevantSymbols.map((item) => `Symbol: ${item}`),
    ...(filters.tests ? pack.relevantTests.map((item) => `Test: ${item}`) : []),
    ...pack.planOrDiagnosis.map((item) => `Plan: ${item}`),
    ...visible.map((item) => `Evidence: ${item.path}${item.startLine ? `:${item.startLine}` : ''}${item.endLine ? `-${item.endLine}` : ''} [${item.evidenceType}]`),
    ...pack.nextBestActions.map((item) => `Next: ${item}`)
  ];
  const content = lines.join('\n').slice(0, 100_000);
  return {
    kind: 'context-pack',
    summary: pack.task,
    intent: pack.intent,
    estimatedTokens: pack.estimatedTokens,
    previewExcerptTokens: estimateTokens(content),
    evidence: visible,
    content
  };
}
