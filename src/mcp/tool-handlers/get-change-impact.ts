import type { EvidenceReference } from '../../types';
import type { McpToolBackend, ToolHandler } from './types';
import { GetChangeImpactInputSchema, type GetChangeImpactInput } from '../tool-schemas';
import { compactSummary, constraintsFrom, dataArray, evidenceFrom } from './task-tool-support';

export function createGetChangeImpactHandler(backend: McpToolBackend): ToolHandler<GetChangeImpactInput> {
  return async (raw, signal) => {
    const input = GetChangeImpactInputSchema.parse(raw);
    const graph = await backend.getSymbolGraph({ symbolId: input.symbolOrFile, filePath: input.symbolOrFile, direction: 'both', depth: 5 }, signal);
    const tests = await backend.findTestEvidence({ symbolId: input.symbolOrFile, filePath: input.symbolOrFile, limit: 20 }, signal);
    const symbols = dataArray(graph.data, 'symbols');
    const calls = dataArray(graph.data, 'calls');
    const dependencies = dataArray(graph.data, 'dependencies');
    const files = new Set<string>([input.symbolOrFile]);
    for (const symbol of symbols) if (typeof symbol.filePath === 'string') files.add(symbol.filePath);
    for (const edge of dependencies) {
      if (typeof edge.fromPath === 'string') files.add(edge.fromPath);
      if (typeof edge.toPath === 'string') files.add(edge.toPath);
    }
    const evidence = evidenceFrom(graph, tests);
    const exported = symbols.filter((symbol) => symbol.exported === true || symbol.accessModifier === 'public');
    const affectedCount = symbols.length + calls.length + dependencies.length;
    const riskLevel = exported.length > 0 || affectedCount > 10 ? 'high' : affectedCount > 3 ? 'medium' : 'low';
    const breakingChanges = exported.length
      ? exported.slice(0, 8).map((symbol) => `Changing public symbol ${String(symbol.qualifiedName ?? symbol.name ?? 'unknown')} may break consumers.`)
      : ['No public API break is established by the indexed graph; validate callers before changing behavior.'];
    const requiredTests = tests.evidence.map((item) => `${item.path}${item.startLine ? `:${item.startLine}` : ''}`);
    const constraints = constraintsFrom(graph, tests);
    const summary = compactSummary(`${riskLevel.toUpperCase()} estimated risk for ${input.symbolOrFile}: ${symbols.length} affected symbols and ${files.size} affected files; proposed change: ${input.proposedChange}`);
    const impactEvidence: EvidenceReference[] = evidence;
    return {
      summary, evidence: impactEvidence, constraints,
      nextBestActions: requiredTests.length ? ['Review affected callers before editing.', 'Run the cited tests and add regression coverage for changed behavior.'] : ['Inspect callers and dependent files before editing.', 'Add focused tests because no linked test records were found.'],
      data: {
        symbolOrFile: input.symbolOrFile, proposedChange: input.proposedChange,
        affectedSymbols: symbols, affectedFiles: [...files].sort(), riskLevel,
        breakingChanges, requiredTests,
        riskBasis: 'Heuristic based on indexed relationships and public visibility; confirm against current project behavior.'
      }
    };
  };
}

