import type { McpToolBackend, ToolHandler } from './types';
import { PlanFeatureInputSchema, type PlanFeatureInput } from '../tool-schemas';
import { compactSummary, constraintsFrom, evidenceFrom, packEvidence } from './task-tool-support';

export function createPlanFeatureHandler(backend: McpToolBackend): ToolHandler<PlanFeatureInput> {
  return async (raw, signal) => {
    const input = PlanFeatureInputSchema.parse(raw);
    const query = [input.feature, input.scope].filter(Boolean).join(' ');
    const [search, reusable, architecture, tests] = await Promise.all([
      backend.searchCode({ query, mode: 'hybrid', limit: 12 }, signal),
      backend.findSimilarImplementations({ query: input.feature, limit: 8 }, signal),
      backend.getArchitectureRules({ includeDisabled: false }, signal),
      backend.findTestEvidence({ query: input.feature, limit: 8 }, signal)
    ]);
    const evidence = evidenceFrom(search, reusable, architecture, tests);
    const constraints = [...new Set([...input.constraints, ...constraintsFrom(architecture)])];
    const packed = packEvidence('plan_feature', query, evidence, constraints);
    const files = [...new Set(search.evidence.map((item) => item.path))].slice(0, 8);
    const reusableComponents = reusable.evidence.map((item) => `${item.symbolId ?? 'component'} in ${item.path}${item.startLine ? `:${item.startLine}` : ''}`);
    const implementationPlan = [
      reusableComponents.length ? 'Inspect and reuse the closest existing implementation before adding new abstractions.' : 'No similar implementation was found; define the smallest component that satisfies the feature.',
      files.length ? `Extend the likely insertion points: ${files.join(', ')}.` : 'Locate the owning module and confirm the insertion point.',
      'Implement the smallest vertical slice while preserving the listed constraints.',
      'Add focused tests that cover expected behavior and relevant edge cases.'
    ];
    return {
      summary: compactSummary(`Plan for ${input.feature}: reuse existing patterns, change the smallest set of files, and add focused tests.`),
      evidence, constraints,
      nextBestActions: [...new Set([...packed.actions, ...tests.nextBestActions])].slice(0, 6),
      data: { implementationPlan, filesToCreateModify: files, reusableComponents, architectureConstraints: constraints, testPlan: tests.summary, context: packed.content }
    };
  };
}
