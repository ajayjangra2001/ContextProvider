import { describe, expect, it } from 'vitest';
import type { RetrievalCandidate } from '../../src/types';
import { estimateTokens } from '../../src/utils/tokens';
import { ContextPacker } from '../../src/retrieval/context-packer';
import { TokenBudgetExceededError } from '../../src/retrieval/token-budgeter';

function item(id: string, kind: RetrievalCandidate['sourceKind'], content: string, symbolId?: string): RetrievalCandidate {
  return { id, content, evidence: [{ path: `${id}.ts`, startLine: 3, endLine: 6, ...(symbolId ? { symbolId } : {}), evidenceType: kind }], relevanceScore: 2, sourceKind: kind, tokenEstimate: estimateTokens(content) };
}
describe('ContextPacker', () => {
  it('creates deterministic intent-aware packs with all required fields and evidence', () => {
    const candidates = [item('source', 'source', 'Reusable cache service', 'sym-cache'), item('test', 'test', 'Cache invalidation test'), item('rule', 'architecture', 'Domain must not import the UI layer')];
    const packer = new ContextPacker();
    const budget = { maxTokens: 1000, reservedTokens: 50 };
    const options = { architectureSummary: 'Layered architecture.', constraints: ['Keep public APIs stable.'] };
    const first = packer.pack('plan_feature', { text: 'Add cache support' }, candidates, budget, options);
    const second = packer.pack('plan_feature', { text: 'Add cache support' }, candidates, budget, options);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ task: 'Add cache support', intent: 'plan_feature', architectureSummary: 'Layered architecture.' });
    expect(first.content).toContain('Reusable components');
    expect(first.content).toContain('Keep public APIs stable.');
    expect(first.content).toContain('Domain must not import the UI layer');
    expect(first.evidence.map((e) => e.path)).toEqual(['rule.ts', 'source.ts', 'test.ts']);
    expect(first.estimatedTokens).toBeLessThanOrEqual(950);
    expect(first.nextBestActions.length).toBeGreaterThan(0);
  });
  it('retains architecture evidence in bug diagnosis and handles empty results', () => {
    const packer = new ContextPacker();
    const architecture = item('rule', 'architecture', 'Never remove this architectural constraint');
    const bug = packer.pack('diagnose_bug', { text: 'TypeError at startup' }, [architecture], { maxTokens: 900, reservedTokens: 0 });
    expect(bug.constraints.join('\n')).toContain(architecture.content);
    expect(bug.evidence).toEqual(architecture.evidence);
    const empty = packer.pack('general_question', { text: 'What is this?' }, [], { maxTokens: 700, reservedTokens: 0 });
    expect(empty.includedCandidateIds).toEqual([]);
    expect(empty.content).toContain('(no candidate excerpts)');
  });
  it('does not silently discard mandatory constraints when their text exceeds budget', () => {
    expect(() => new ContextPacker().pack('implement_feature', { text: 'Implement' }, [], { maxTokens: 30, reservedTokens: 0 }, { constraints: ['Critical constraint '.repeat(100)] })).toThrow(TokenBudgetExceededError);
  });
  it('caps caller-supplied token budgets and candidate counts to production limits', () => {
    const pack = new ContextPacker().pack('general_question', { text: 'Explain' }, [item('one', 'source', 'Small excerpt')], { maxTokens: 50_000, reservedTokens: 0, maxCandidates: 10_000 });
    expect(pack.budget.maxTokens).toBe(6_000);
    expect(pack.budget.maxCandidates).toBe(100);
    expect(pack.estimatedTokens).toBeLessThanOrEqual(6_000);
  });
});
