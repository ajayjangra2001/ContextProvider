import type { RetrievalCandidate } from '../types';

export interface RelevanceSignals {
  readonly semantic?: number;
  readonly keyword?: number;
  readonly symbol?: number;
  readonly dependencyProximity?: number;
  readonly activeFileProximity?: number;
  readonly testRelationship?: number;
  readonly recency?: number;
  readonly architecture?: number;
}
export interface RelevanceWeights extends Required<RelevanceSignals> {}
export const DEFAULT_RELEVANCE_WEIGHTS: RelevanceWeights = { semantic: 0.2, keyword: 0.2, symbol: 0.16, dependencyProximity: 0.12, activeFileProximity: 0.1, testRelationship: 0.08, recency: 0.06, architecture: 0.08 };

export class RelevanceRanker {
  public rank(candidates: readonly RetrievalCandidate[], signals: ReadonlyMap<string, RelevanceSignals> = new Map(), weights: Partial<RelevanceWeights> = {}): RetrievalCandidate[] {
    const selected = { ...DEFAULT_RELEVANCE_WEIGHTS, ...weights };
    const maxScore = Math.max(1, ...candidates.map((candidate) => candidate.relevanceScore));
    return candidates.map((candidate) => {
      const value = signals.get(candidate.id) ?? {};
      const score = Object.entries(selected).reduce((sum, [key, weight]) => sum + weight * clamp(value[key as keyof RelevanceSignals] ?? (key === 'keyword' ? candidate.relevanceScore / maxScore : 0)), 0);
      return { ...candidate, relevanceScore: score };
    }).sort((a, b) => b.relevanceScore - a.relevanceScore || a.id.localeCompare(b.id));
  }
}
function clamp(value: number): number { return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0)); }
