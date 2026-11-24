/**
 * Estimates token count deterministically using roughly one token per four
 * Unicode code points. This is a planning heuristic, not an exact model
 * tokenizer; language, punctuation, and model vocabularies change real counts.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(Array.from(text).length / 4);
}

export function fitsTokenBudget(text: string, maxTokens: number): boolean {
  return Number.isFinite(maxTokens) && maxTokens >= 0 && estimateTokens(text) <= maxTokens;
}
