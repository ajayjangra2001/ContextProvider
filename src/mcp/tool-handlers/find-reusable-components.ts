import { FindReusableComponentsInputSchema, type FindReusableComponentsInput } from '../tool-schemas';
import type { McpToolBackend, ToolHandler } from './types';
export function createFindReusableComponentsHandler(backend: McpToolBackend): ToolHandler<FindReusableComponentsInput> {
  return async (input, signal) => backend.findReusableComponents(FindReusableComponentsInputSchema.parse(input), signal);
}
