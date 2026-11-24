import { GetArchitectureRulesInputSchema, type GetArchitectureRulesInput } from '../tool-schemas';
import type { McpToolBackend, ToolHandler } from './types';
export function createGetArchitectureRulesHandler(backend: McpToolBackend): ToolHandler<GetArchitectureRulesInput> {
  return async (input, signal) => backend.getArchitectureRules(GetArchitectureRulesInputSchema.parse(input), signal);
}
