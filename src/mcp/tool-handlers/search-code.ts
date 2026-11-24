import { SearchCodeInputSchema, type SearchCodeInput } from '../tool-schemas';
import type { McpToolBackend, ToolHandler } from './types';
import { McpToolError } from '../../utils/errors';
export function createSearchCodeHandler(backend: McpToolBackend): ToolHandler<SearchCodeInput> {
  return async (input, signal) => {
    if (signal.aborted) throw new McpToolError('Tool call was cancelled.');
    return backend.searchCode(SearchCodeInputSchema.parse(input), signal);
  };
}
