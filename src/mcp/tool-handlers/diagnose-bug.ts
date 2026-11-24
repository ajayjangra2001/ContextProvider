import type { McpToolBackend, ToolHandler } from './types';
import { DiagnoseBugInputSchema, type DiagnoseBugInput } from '../tool-schemas';
import { compactSummary, constraintsFrom, evidenceFrom, packEvidence } from './task-tool-support';

export function createDiagnoseBugHandler(backend: McpToolBackend): ToolHandler<DiagnoseBugInput> {
  return async (raw, signal) => {
    const input = DiagnoseBugInputSchema.parse(raw);
    const query = [input.symptom, input.expectedBehavior, input.observedBehavior, input.errorOrLog, input.affectedArea].filter(Boolean).join(' ');
    const [search, tests] = await Promise.all([
      backend.searchCode({ query, mode: 'hybrid', limit: 12 }, signal),
      backend.findTestEvidence({ query: input.affectedArea ?? input.symptom, limit: 10 }, signal)
    ]);
    const graph = search.evidence[0] ? await backend.getSymbolGraph({ filePath: search.evidence[0].path, direction: 'both', depth: 3 }, signal) : emptyResponse();
    const evidence = evidenceFrom(search, tests, graph);
    const constraints = constraintsFrom(search, tests, graph);
    const packed = packEvidence('diagnose_bug', query, evidence, constraints, { maxTokens: 1500 });
    const hypotheses = evidence.length
      ? evidence.slice(0, 5).map((item, index) => ({ rank: index + 1, statement: `A relevant behavior or dependency may be located near ${item.path}${item.startLine ? `:${item.startLine}` : ''}.`, confidence: 'low', evidence: [item], confirmed: false }))
      : [{ rank: 1, statement: 'The current index contains no evidence matching this symptom; the cause is undetermined.', confidence: 'none', evidence: [], confirmed: false }];
    const missingCoverage = tests.evidence.length === 0;
    const investigation = [
      'Reproduce the reported behavior and compare expected with observed results.',
      ...search.evidence.slice(0, 3).map((item) => `Inspect ${item.path}${item.startLine ? `:${item.startLine}` : ''} along the related execution path.`),
      missingCoverage ? 'No matching indexed tests were found; identify or add a focused regression test.' : 'Run the cited tests and check whether they exercise the reported path.'
    ];
    return {
      summary: compactSummary(`Diagnosis for: ${input.symptom}. Hypotheses are unconfirmed and should be tested against the cited evidence.`),
      evidence, constraints,
      nextBestActions: [...new Set([...investigation, ...search.nextBestActions, ...tests.nextBestActions, ...packed.actions])].slice(0, 7),
      data: {
        rankedHypotheses: hypotheses,
        recommendedInvestigation: investigation,
        fixDirection: evidence.length ? 'Use the evidence to localize the failing path, then make the smallest verified correction.' : 'Collect a reproduction, relevant files, and logs before proposing a fix.',
        relevantTests: tests.evidence,
        missingTestCoverage: missingCoverage ? [`No indexed test evidence for ${input.affectedArea ?? input.symptom}.`] : [],
        context: packed.content
      }
    };
  };
}

function emptyResponse() { return { summary: '', evidence: [], constraints: [], nextBestActions: [], data: {} }; }
