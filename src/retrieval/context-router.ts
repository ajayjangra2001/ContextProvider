import { INTENT_TOKEN_BUDGETS } from '../constants';
import type { ContextPack, IntentType, RetrievalCandidate, RetrievalQuery, TokenBudget } from '../types';
import { ContextPacker, type ContextPackOptions } from './context-packer';
import { IntentClassifier, type IntentClassificationInput } from './intent-classifier';

export function defaultTokenBudget(intent: IntentType, overrides: Partial<TokenBudget> = {}): TokenBudget {
  return { maxTokens: overrides.maxTokens ?? INTENT_TOKEN_BUDGETS[intent], reservedTokens: overrides.reservedTokens ?? 0, ...(overrides.maxCandidates === undefined ? {} : { maxCandidates: overrides.maxCandidates }) };
}

export interface ContextRouter {
  classify(request: string, metadata?: Omit<IntentClassificationInput, 'request'>): IntentType;
  buildContextPack(intent: IntentType, query: RetrievalQuery, candidates: readonly RetrievalCandidate[], budget?: TokenBudget, options?: ContextPackOptions): ContextPack;
}

/** Local-only router joining intent classification, intent budgets, and context packaging. */
export class LocalContextRouter implements ContextRouter {
  public constructor(private readonly classifier = new IntentClassifier(), private readonly packer = new ContextPacker()) {}
  public classify(request: string, metadata: Omit<IntentClassificationInput, 'request'> = {}): IntentType { return this.classifier.classify({ request, ...metadata }); }
  public buildContextPack(intent: IntentType, query: RetrievalQuery, candidates: readonly RetrievalCandidate[], budget?: TokenBudget, options: ContextPackOptions = {}): ContextPack {
    return this.packer.pack(intent, query, candidates, defaultTokenBudget(intent, budget), options);
  }
  public classifyAndBuild(request: string, query: Omit<RetrievalQuery, 'text'>, candidates: readonly RetrievalCandidate[], metadata: Omit<IntentClassificationInput, 'request'> = {}, budget?: TokenBudget, options: ContextPackOptions = {}): ContextPack {
    const intent = this.classify(request, metadata);
    return this.buildContextPack(intent, { ...query, text: request }, candidates, budget, options);
  }
}
