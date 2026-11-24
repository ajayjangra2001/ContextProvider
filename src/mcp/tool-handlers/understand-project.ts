import type { McpToolBackend, ToolHandler } from './types';
import { UnderstandProjectInputSchema, type UnderstandProjectInput } from '../tool-schemas';
import { compactSummary, constraintsFrom, evidenceFrom } from './task-tool-support';

export function createUnderstandProjectHandler(backend: McpToolBackend): ToolHandler<UnderstandProjectInput> {
  return async (raw, signal) => {
    const input = UnderstandProjectInputSchema.parse(raw);
    if (backend.understandProject) return backend.understandProject(input, signal);
    const search = await backend.searchCode({ query: input.topic, mode: 'hybrid', limit: input.depth === 'detailed' ? 20 : 8 }, signal);
    const architecture = input.includeArchitecture ? await backend.getArchitectureRules({ includeDisabled: false }, signal) : emptyResponse();
    const evidence = evidenceFrom(search, architecture);
    const constraints = constraintsFrom(search, architecture);
    const flow = Array.isArray(search.data.flow) ? search.data.flow.slice(0, 8)
      : Array.isArray(search.data.calls) ? search.data.calls.slice(0, 8) : [];
    const context = evidence.slice(0, 8).map((item) => `- ${item.path}${item.startLine ? `:${item.startLine}` : ''} [${item.evidenceType}]`).join('\n');
    return {
      summary: compactSummary(search.summary || `Project context for ${input.topic}.`),
      evidence, constraints,
      nextBestActions: [...new Set([...search.nextBestActions, 'Request a focused symbol graph for a verified entry point.'])].slice(0, 3),
      data: {
        topic: input.topic,
        depth: input.depth,
        flow,
        context,
        architectureBrief: { codeObserved: [], documentationDescribed: [], unknowns: ['The backend does not provide a verified project overview.'] },
        truncated: true,
        followUpOptions: ['search_code for a specific symbol or path', 'get_symbol_graph for a selected entry point']
      }
    };
  };
}

function emptyResponse() { return { summary: '', evidence: [], constraints: [], nextBestActions: [], data: {} }; }
