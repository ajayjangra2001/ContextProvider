import type { McpResponseEnvelope } from '../tool-schemas';
import type { FindReusableComponentsInput, FindSimilarImplementationsInput, FindTestEvidenceInput, GetArchitectureRulesInput, GetSymbolGraphInput, SearchCodeInput, UnderstandProjectInput } from '../tool-schemas';

export interface McpToolBackend {
  searchCode(input: SearchCodeInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
  getSymbolGraph(input: GetSymbolGraphInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
  getArchitectureRules(input: GetArchitectureRulesInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
  findReusableComponents(input: FindReusableComponentsInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
  findSimilarImplementations(input: FindSimilarImplementationsInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
  findTestEvidence(input: FindTestEvidenceInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
  understandProject?(input: UnderstandProjectInput, signal: AbortSignal): Promise<McpResponseEnvelope>;
}
export type ToolHandler<I> = (input: I, signal: AbortSignal) => Promise<unknown>;
