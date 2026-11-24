import type { IntentType, McpExecutionMetric } from '../types';
import { estimateTokens } from '../utils/tokens';
import { LatestContextPackPreviewSchema, type McpResponseEnvelope } from './tool-schemas';
import { writeLatestPreview } from './latest-preview-store';

export async function writeLatestContextPreview(
  filePath: string,
  intent: IntentType,
  response: McpResponseEnvelope,
  execution?: Pick<McpExecutionMetric, 'requestId' | 'responseBytes' | 'estimatedTokens' | 'estimator' | 'indexRevision'>
    & Partial<Pick<McpExecutionMetric, 'executionId' | 'protocolRequestId' | 'serverSessionId' | 'completedAt'>>
): Promise<void> {
  const content = response.data.context;
  if (typeof content !== 'string') return;
  const preview = LatestContextPackPreviewSchema.parse({
    schemaVersion: 1,
    generatedAt: execution?.completedAt ?? new Date().toISOString(),
    ...(execution?.requestId ? { requestId: execution.requestId } : {}),
    ...(execution?.executionId ? { executionId: execution.executionId } : {}),
    ...(execution?.protocolRequestId ? { protocolRequestId: execution.protocolRequestId } : {}),
    ...(execution?.serverSessionId ? { serverSessionId: execution.serverSessionId } : {}),
    summary: response.summary.slice(0, 2_000),
    content: content.slice(0, 100_000),
    intent,
    estimatedTokens: estimateTokens(content),
    previewExcerptTokens: estimateTokens(content),
    ...(execution?.responseBytes !== undefined ? { responseBytes: execution.responseBytes } : {}),
    ...(execution?.estimatedTokens !== undefined ? { returnedTokens: execution.estimatedTokens } : {}),
    ...(execution?.estimator ? { estimator: execution.estimator } : {}),
    ...(execution?.indexRevision ? { indexRevision: execution.indexRevision } : {}),
    evidence: response.evidence.slice(0, 100)
  });
  await writeLatestPreview(filePath, preview);
}
