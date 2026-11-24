import type { McpExecutionMetric, McpToolName } from '../types';
import type { McpResponseEnvelope } from './tool-schemas';
import { LatestToolResponsePreviewSchema } from './tool-schemas';
import { writeLatestPreview } from './latest-preview-store';

export async function writeLatestToolResponsePreview(
  filePath: string,
  toolName: McpToolName,
  response: McpResponseEnvelope,
  execution: Pick<McpExecutionMetric, 'requestId' | 'indexRevision'>
    & Partial<Pick<McpExecutionMetric, 'executionId' | 'protocolRequestId' | 'serverSessionId'>>
    & Required<Pick<McpExecutionMetric, 'completedAt' | 'resultCount' | 'truncated'>>
    & Pick<McpExecutionMetric, 'responseBytes' | 'estimatedTokens' | 'estimator'>
): Promise<void> {
  const preview = LatestToolResponsePreviewSchema.parse({
    schemaVersion: 1,
    generatedAt: execution.completedAt,
    requestId: execution.requestId,
    ...(execution.executionId ? { executionId: execution.executionId } : {}),
    ...(execution.protocolRequestId ? { protocolRequestId: execution.protocolRequestId } : {}),
    ...(execution.serverSessionId ? { serverSessionId: execution.serverSessionId } : {}),
    toolName,
    summary: response.summary.slice(0, 2_000),
    ...(execution.responseBytes !== undefined ? { responseBytes: execution.responseBytes } : {}),
    ...(execution.estimatedTokens !== undefined ? { estimatedTokens: execution.estimatedTokens } : {}),
    ...(execution.estimator ? { estimator: execution.estimator } : {}),
    resultCount: execution.resultCount,
    ...(execution.indexRevision ? { indexRevision: execution.indexRevision } : {}),
    truncated: execution.truncated,
    evidence: response.evidence.slice(0, 100)
  });
  await writeLatestPreview(filePath, preview);
}
