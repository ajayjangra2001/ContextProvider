import { GetSymbolGraphInputSchema, type GetSymbolGraphInput } from '../tool-schemas';
import type { McpToolBackend, ToolHandler } from './types';
export function createGetSymbolGraphHandler(backend: McpToolBackend): ToolHandler<GetSymbolGraphInput> {
  return async (input, signal) => backend.getSymbolGraph(GetSymbolGraphInputSchema.parse(input), signal);
}
