import { FindSimilarImplementationsInputSchema, type FindSimilarImplementationsInput } from '../tool-schemas';
import type { McpToolBackend, ToolHandler } from './types';
export function createFindSimilarImplementationsHandler(backend: McpToolBackend): ToolHandler<FindSimilarImplementationsInput> {
  return async (input, signal) => backend.findSimilarImplementations(FindSimilarImplementationsInputSchema.parse(input), signal);
}
