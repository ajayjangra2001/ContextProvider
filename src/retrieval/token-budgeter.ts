import type { RetrievalCandidate, TokenBudget } from '../types';
import { estimateTokens } from '../utils/tokens';

export interface BudgetedCandidates { readonly candidates: readonly RetrievalCandidate[]; readonly estimatedTokens: number; readonly truncated: boolean; }
export class TokenBudgetExceededError extends Error { public constructor(message: string) { super(message); this.name = 'TokenBudgetExceededError'; } }
export type ContextAllocation = 'architecture' | 'primary' | 'dependencies' | 'tests' | 'documentation' | 'other';
export interface TokenBudgeter { fit(candidates: readonly RetrievalCandidate[], budget: TokenBudget, fixedTokens?: number): BudgetedCandidates; }
export const DEFAULT_CONTEXT_ALLOCATION: Readonly<Record<ContextAllocation, number>> = { architecture: 0.15, primary: 0.4, dependencies: 0.15, tests: 0.1, documentation: 0.1, other: 0 };

/** Selects relevance-ranked candidates while reserving explicit token shares by evidence type. */
export class WeightedTokenBudgeter implements TokenBudgeter {
  public fit(candidates: readonly RetrievalCandidate[], budget: TokenBudget, fixedTokens = 0): BudgetedCandidates {
    const usable = Math.max(0, Math.floor(budget.maxTokens - budget.reservedTokens));
    const available = usable - Math.max(0, Math.ceil(fixedTokens));
    const limit = Math.max(0, budget.maxCandidates ?? Number.MAX_SAFE_INTEGER);
    const sorted = [...candidates].sort((a, b) => b.relevanceScore - a.relevanceScore || a.id.localeCompare(b.id));
    const mandatory = sorted.filter((item) => category(item) === 'architecture');
    const mandatoryTokens = mandatory.reduce((sum, item) => sum + candidateTokens(item), 0);
    if (mandatoryTokens > available || mandatory.length > limit) throw new TokenBudgetExceededError('Architecture constraints do not fit in the available context budget; increase the budget or shorten the constraints explicitly.');

    const selected = new Map<string, RetrievalCandidate>();
    let used = 0;
    for (const candidate of mandatory) { selected.set(candidate.id, candidate); used += candidateTokens(candidate); }
    let truncated = false;
    const shares = DEFAULT_CONTEXT_ALLOCATION;
    const categoryOrder: ContextAllocation[] = ['primary', 'dependencies', 'tests', 'documentation', 'other'];
    for (const group of categoryOrder) {
      const cap = Math.floor(usable * shares[group]);
      let groupUsed = 0;
      for (const candidate of sorted.filter((item) => category(item) === group && !selected.has(item.id))) {
        if (selected.size >= limit) { truncated = true; break; }
        const cost = candidateTokens(candidate);
        const quota = Math.min(cap - groupUsed, available - used);
        if (quota <= 0) break;
        if (cost <= quota) { selected.set(candidate.id, candidate); used += cost; groupUsed += cost; }
        else if (quota > 0) {
          const shortened = truncateCandidate(candidate, quota);
          if (shortened) { selected.set(candidate.id, shortened); const shortenedCost = candidateTokens(shortened); used += shortenedCost; groupUsed += shortenedCost; truncated = true; }
          truncated = true;
        }
      }
    }
    // Redistribute unused category shares by global relevance without displacing protected constraints.
    for (const candidate of sorted) {
      if (selected.has(candidate.id)) continue;
      if (selected.size >= limit || used >= available) { truncated = true; continue; }
      const quota = available - used;
      const cost = candidateTokens(candidate);
      if (cost <= quota) { selected.set(candidate.id, candidate); used += cost; }
      else {
        const shortened = truncateCandidate(candidate, quota);
        if (shortened) { selected.set(candidate.id, shortened); used += candidateTokens(shortened); }
        truncated = true;
      }
    }
    const result = [...selected.values()].sort((a, b) => categoryOrderIndex(category(a)) - categoryOrderIndex(category(b)) || b.relevanceScore - a.relevanceScore || a.id.localeCompare(b.id));
    return { candidates: result, estimatedTokens: result.reduce((sum, item) => sum + candidateTokens(item), 0), truncated };
  }
}

function candidateTokens(candidate: RetrievalCandidate): number { return estimateTokens(`- [${candidate.id}] ${candidate.content}`); }
function truncateCandidate(candidate: RetrievalCandidate, maxTokens: number): RetrievalCandidate | undefined {
  if (maxTokens <= estimateTokens(`- [${candidate.id}] …`)) return undefined;
  const prefixCost = estimateTokens(`- [${candidate.id}] `);
  const contentPoints = Math.max(0, (maxTokens - prefixCost) * 4 - 1);
  const content = `${Array.from(candidate.content).slice(0, contentPoints).join('')}…`;
  const result = { ...candidate, content, tokenEstimate: estimateTokens(content) };
  return candidateTokens(result) <= maxTokens ? result : undefined;
}
function category(candidate: RetrievalCandidate): ContextAllocation {
  const kinds = candidate.evidence.map((e) => e.evidenceType);
  if (kinds.includes('architecture')) return 'architecture';
  if (kinds.includes('test') || candidate.sourceKind === 'test') return 'tests';
  if (kinds.includes('dependency') || candidate.sourceKind === 'dependency') return 'dependencies';
  if (kinds.includes('documentation') || candidate.sourceKind === 'documentation') return 'documentation';
  if (kinds.includes('source') || candidate.sourceKind === 'source') return 'primary';
  return 'other';
}
function categoryOrderIndex(value: ContextAllocation): number { return ({ architecture: 0, primary: 1, dependencies: 2, tests: 3, documentation: 4, other: 5 })[value]; }
