import { FindTestEvidenceInputSchema, type FindTestEvidenceInput } from '../tool-schemas';
import type { McpToolBackend, ToolHandler } from './types';
export function createFindTestEvidenceHandler(backend: McpToolBackend): ToolHandler<FindTestEvidenceInput> {
  return async (input, signal) => backend.findTestEvidence(FindTestEvidenceInputSchema.parse(input), signal);
}
