import { describe, expect, it } from 'vitest';
import type { RetrievalCandidate } from '../../src/types';
import { estimateTokens } from '../../src/utils/tokens';
import { TokenBudgetExceededError, WeightedTokenBudgeter } from '../../src/retrieval/token-budgeter';

const candidate = (id: string, kind: RetrievalCandidate['sourceKind'], content: string): RetrievalCandidate => ({ id, content, evidence: [{ path: `${id}.ts`, evidenceType: kind }], relevanceScore: 1, sourceKind: kind, tokenEstimate: estimateTokens(content) });
describe('WeightedTokenBudgeter', () => {
  it('fits ordinary candidates inside usable budget and is deterministic', () => {
    const candidates = [candidate('a', 'source', 'alpha '.repeat(90)), candidate('b', 'test', 'beta '.repeat(80)), candidate('c', 'documentation', 'gamma '.repeat(80))];
    const budget = { maxTokens: 100, reservedTokens: 10 };
    const first = new WeightedTokenBudgeter().fit(candidates, budget);
    const second = new WeightedTokenBudgeter().fit(candidates, budget);
    expect(first).toEqual(second);
    expect(first.estimatedTokens).toBeLessThanOrEqual(90);
    expect(first.truncated).toBe(true);
  });
  it('preserves architecture constraints and fails explicitly when they cannot fit', () => {
    const architecture = candidate('rule', 'architecture', 'must preserve this constraint');
    const fit = new WeightedTokenBudgeter().fit([architecture], { maxTokens: 40, reservedTokens: 0 });
    expect(fit.candidates).toEqual([architecture]);
    expect(() => new WeightedTokenBudgeter().fit([architecture], { maxTokens: 3, reservedTokens: 0 })).toThrow(TokenBudgetExceededError);
  });
  it('handles empty candidates', () => { expect(new WeightedTokenBudgeter().fit([], { maxTokens: 30, reservedTokens: 5 })).toMatchObject({ candidates: [], estimatedTokens: 0, truncated: false }); });
});
