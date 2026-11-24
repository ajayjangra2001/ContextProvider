import type { ContextPack, EvidenceReference, IntentType, RetrievalCandidate, RetrievalQuery, TokenBudget } from '../types';
import { estimateTokens } from '../utils/tokens';
import { TokenBudgetExceededError, WeightedTokenBudgeter } from './token-budgeter';
import { MAX_CONTEXT_PACK_TOKENS, MAX_RETRIEVAL_RESULTS } from '../constants';

export interface ContextPackOptions {
  readonly architectureSummary?: string;
  readonly reusableComponents?: readonly string[];
  readonly relevantSymbols?: readonly string[];
  readonly constraints?: readonly string[];
  readonly relevantTests?: readonly string[];
  readonly planOrDiagnosis?: readonly string[];
  readonly nextBestActions?: readonly string[];
}

/** Creates deterministic, intent-aware packs while preserving every architecture constraint. */
export class ContextPacker {
  public constructor(private readonly budgeter = new WeightedTokenBudgeter()) {}

  public pack(intent: IntentType, query: RetrievalQuery, candidates: readonly RetrievalCandidate[], budget: TokenBudget, options: ContextPackOptions = {}): ContextPack {
    if (query.text.length > 4_000) throw new TokenBudgetExceededError('Context-pack task exceeds the 4,000-character limit.');
    if (!Number.isFinite(budget.maxTokens) || budget.maxTokens <= 0 || !Number.isFinite(budget.reservedTokens) || budget.reservedTokens < 0) throw new TokenBudgetExceededError('Token budget values must be finite and positive.');
    const safeBudget: TokenBudget = { ...budget, maxTokens: Math.min(MAX_CONTEXT_PACK_TOKENS, Math.floor(budget.maxTokens)), reservedTokens: Math.min(MAX_CONTEXT_PACK_TOKENS, Math.floor(budget.reservedTokens)), maxCandidates: Math.min(MAX_RETRIEVAL_RESULTS, Math.max(0, Math.floor(budget.maxCandidates ?? MAX_RETRIEVAL_RESULTS))) };
    const boundedCandidates = candidates.slice(0, MAX_RETRIEVAL_RESULTS);
    const ordered = prioritize(intent, boundedCandidates);
    const architecture = ordered.filter((candidate) => candidate.evidence.some((e) => e.evidenceType === 'architecture'));
    const ordinary = ordered.filter((candidate) => !architecture.includes(candidate));
    const makeFixed = (selected: readonly RetrievalCandidate[]) => ({
      task: query.text,
      intent,
      architectureSummary: options.architectureSummary ?? 'No architecture summary supplied.',
      reusableComponents: options.reusableComponents ?? (intent === 'plan_feature' ? selected.filter((candidate) => candidate.evidence.some((e) => e.symbolId)).slice(0, 5).map((candidate) => candidate.content.slice(0, 200)) : []),
      relevantSymbols: dedupeStrings(options.relevantSymbols ?? selected.flatMap((candidate) => candidate.evidence.filter((e) => e.symbolId).map((e) => `${e.symbolId} (${e.path}:${e.startLine ?? '?'})`)).slice(0, 10)),
      constraints: dedupeStrings([...(options.constraints ?? []), ...architecture.map((candidate) => `[${candidate.id}] ${candidate.content}`)]),
      relevantTests: dedupeStrings(options.relevantTests ?? selected.filter((candidate) => candidate.sourceKind === 'test' || candidate.evidence.some((e) => e.evidenceType === 'test')).slice(0, 5).map((candidate) => `${candidate.evidence[0]?.path ?? candidate.id}: ${candidate.content.slice(0, 180)}`)),
      planOrDiagnosis: options.planOrDiagnosis ?? derivePlan(intent, query.text, selected),
      nextBestActions: options.nextBestActions ?? defaultActions(intent, selected.length > 0)
    });
    const initialFixed = makeFixed([]);
    let selected = this.budgeter.fit(ordinary, safeBudget, estimateTokens(render(initialFixed, [])));
    let fixed = makeFixed(selected.candidates);
    selected = this.budgeter.fit(ordinary, safeBudget, estimateTokens(render(fixed, [])));
    let nonArchitecture = [...selected.candidates];
    fixed = makeFixed(nonArchitecture);
    let included = [...architecture, ...nonArchitecture];
    // Architecture candidate text is present in Constraints and is not duplicated in evidence excerpts.
    let content = render(fixed, nonArchitecture);
    const usable = Math.max(0, safeBudget.maxTokens - safeBudget.reservedTokens);
    // Enforce the final rendered size, accounting for headers and labels omitted by the heuristic estimator.
    while (estimateTokens(content) > usable) {
      const removable = nonArchitecture.sort((a, b) => a.relevanceScore - b.relevanceScore || b.id.localeCompare(a.id))[0];
      if (!removable) throw new TokenBudgetExceededError('Required task, architecture, or constraint text exceeds the available token budget.');
      nonArchitecture = nonArchitecture.filter((candidate) => candidate.id !== removable.id);
      fixed = makeFixed(nonArchitecture);
      included = [...architecture, ...nonArchitecture];
      content = render(fixed, nonArchitecture);
    }
    const evidence = uniqueEvidence(included.flatMap((candidate) => candidate.evidence));
    return {
      ...fixed,
      query: query.text,
      content,
      evidence,
      includedCandidateIds: included.map((candidate) => candidate.id),
      estimatedTokens: estimateTokens(content),
      budget: safeBudget,
      truncated: selected.truncated || included.length < candidates.length
    };
  }
}

function prioritize(intent: IntentType, candidates: readonly RetrievalCandidate[]): RetrievalCandidate[] {
  const preference: Record<IntentType, readonly string[]> = {
    understand_project: ['architecture', 'dependency', 'documentation', 'source', 'test', 'history'],
    plan_feature: ['architecture', 'source', 'dependency', 'test', 'documentation', 'history'],
    implement_feature: ['source', 'dependency', 'architecture', 'test', 'documentation', 'history'],
    diagnose_bug: ['source', 'test', 'history', 'dependency', 'architecture', 'documentation'],
    refactor: ['source', 'dependency', 'test', 'architecture', 'documentation', 'history'],
    write_tests: ['test', 'source', 'documentation', 'dependency', 'architecture', 'history'],
    review_change: ['source', 'test', 'dependency', 'architecture', 'history', 'documentation'],
    general_question: ['source', 'documentation', 'architecture', 'dependency', 'test', 'history']
  };
  const order = preference[intent];
  return [...candidates].sort((a, b) => order.indexOf(a.sourceKind) - order.indexOf(b.sourceKind) || b.relevanceScore - a.relevanceScore || a.id.localeCompare(b.id));
}
function derivePlan(intent: IntentType, task: string, candidates: readonly RetrievalCandidate[]): readonly string[] {
  const action = candidates.slice(0, 5).map((candidate) => `${candidate.evidence[0]?.path ?? candidate.id}: ${candidate.content.slice(0, 240)}`);
  if (intent === 'diagnose_bug') return [`Symptom: ${task}`, ...action.map((item, index) => `Hypothesis ${index + 1}: ${item}`), 'Validate each hypothesis with a focused test or reproduction.'];
  if (intent === 'plan_feature') return ['Confirm feature scope and constraints.', ...action.map((item) => `Inspect insertion point: ${item}`), 'Define implementation steps and a test plan.'];
  if (intent === 'refactor') return ['Map callers and dependencies before changing shared behavior.', ...action, 'Run focused tests, then the broader suite.'];
  if (intent === 'write_tests') return ['Identify target behavior and existing test patterns.', ...action, 'Add cases for normal, boundary, and failure behavior.'];
  if (intent === 'understand_project') return ['Review architecture and execution flow.', ...action];
  return action.length ? action : ['Use the task description to guide the next step.'];
}
function defaultActions(intent: IntentType, hasEvidence: boolean): readonly string[] {
  if (!hasEvidence) return ['Broaden the query or provide an active file and selection.'];
  if (intent === 'diagnose_bug') return ['Reproduce the symptom.', 'Run the most relevant tests.', 'Compare recent changes around the failing path.'];
  if (intent === 'write_tests') return ['Follow the cited test patterns.', 'Cover boundary and failure cases.'];
  if (intent === 'understand_project') return ['Trace the cited execution path.', 'Inspect the linked interfaces and tests.'];
  return ['Inspect the cited insertion points.', 'Review constraints before changing shared interfaces.', 'Run relevant tests.'];
}
function render(pack: Omit<ContextPack, 'query' | 'content' | 'evidence' | 'includedCandidateIds' | 'estimatedTokens' | 'budget' | 'truncated'>, candidates: readonly RetrievalCandidate[]): string {
  const lines = [
    '# Task', pack.task || '(empty task)', '', '# Intent', pack.intent, '', '# Architecture summary', pack.architectureSummary,
    '', '# Reusable components', list(pack.reusableComponents), '', '# Relevant symbols', list(pack.relevantSymbols),
    '', '# Constraints', list(pack.constraints), '', '# Relevant tests', list(pack.relevantTests), '', '# Plan or diagnosis', list(pack.planOrDiagnosis),
    '', '# Evidence excerpts', candidates.length ? candidates.map((candidate) => `- [${candidate.id}] ${candidate.content}`).join('\n') : '(no candidate excerpts)',
    '', '# Next best actions', list(pack.nextBestActions)
  ];
  return lines.join('\n');
}
function list(items: readonly string[]): string { return items.length ? items.map((item) => `- ${item}`).join('\n') : '(none)'; }
function dedupeStrings(items: readonly string[]): string[] { return [...new Set(items)]; }
function uniqueEvidence(items: readonly EvidenceReference[]): EvidenceReference[] { return [...new Map(items.map((item) => [`${item.path}\0${item.startLine ?? ''}\0${item.endLine ?? ''}\0${item.symbolId ?? ''}\0${item.evidenceType}`, item])).values()]; }
