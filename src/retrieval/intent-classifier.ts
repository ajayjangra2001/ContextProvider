import type { IntentType } from '../types';

export interface IntentClassificationInput {
  readonly request: string;
  readonly activeFilePath?: string;
  readonly selectionText?: string;
  readonly errorLog?: string;
}
export interface IntentClassification { readonly intent: IntentType; readonly confidence: number; readonly reasons: readonly string[]; }
const PATTERNS: ReadonlyArray<{ intent: IntentType; pattern: RegExp; score: number; reason: string }> = [
  { intent: 'diagnose_bug', pattern: /\b(error|exception|bug|broken|fails?|failing|stack trace|crash|unexpected|regression|not working)\b/i, score: 5, reason: 'bug or error indicators' },
  { intent: 'write_tests', pattern: /\b(write|add|create|update|fix|run)\b.{0,30}\b(tests?|specs?|fixtures?|coverage)\b|\btest cases?\b/i, score: 5, reason: 'test-writing request structure' },
  { intent: 'review_change', pattern: /\b(review|audit|inspect|check)\b.{0,30}\b(change|diff|patch|pr|code)\b|\bfind (bugs|issues|risks)\b/i, score: 5, reason: 'review request structure' },
  { intent: 'refactor', pattern: /\b(refactor|restructure|simplify|extract|deduplicate|clean up)\b/i, score: 4, reason: 'refactoring keywords' },
  { intent: 'implement_feature', pattern: /\b(implement|build|add|create|introduce|wire up)\b.{0,60}\b(feature|support|functionality|capability|endpoint|command|class|module)\b/i, score: 4, reason: 'implementation request structure' },
  { intent: 'plan_feature', pattern: /\b(plan|design|propose|break down|scope)\b.{0,60}\b(feature|change|support|implementation|migration)\b/i, score: 4, reason: 'planning request structure' },
  { intent: 'understand_project', pattern: /\b(explain|understand|overview|architecture|how does|walk me through|execution flow)\b/i, score: 3, reason: 'project understanding question' }
];

/** Local deterministic heuristic classification; no model or network calls. */
export class IntentClassifier {
  public classify(input: string | IntentClassificationInput): IntentType { return this.classifyDetailed(input).intent; }

  public classifyDetailed(input: string | IntentClassificationInput): IntentClassification {
    const context: IntentClassificationInput = typeof input === 'string' ? { request: input } : input;
    const request = context.request.trim();
    const scores = new Map<IntentType, { score: number; reasons: string[] }>();
    const add = (intent: IntentType, score: number, reason: string): void => {
      const current = scores.get(intent) ?? { score: 0, reasons: [] };
      current.score += score; current.reasons.push(reason); scores.set(intent, current);
    };
    for (const rule of PATTERNS) if (rule.pattern.test(request)) add(rule.intent, rule.score, rule.reason);
    if (/(?:^|\n)\s*(?:at\s+\S+\s+\(.*:\d+|(?:error|warning)\s*[:\[]|\w+exception\b)/i.test(request)) add('diagnose_bug', 3, 'stack trace or diagnostic format');
    if (context.errorLog?.trim()) add('diagnose_bug', 5, 'error log metadata is present');
    if (context.selectionText?.trim()) add('implement_feature', 1, 'selection metadata is present');
    if (context.activeFilePath && /\.(test|spec)\.[^.]+$/i.test(context.activeFilePath)) add('write_tests', 2, 'active file is a test file');
    if (!scores.size) return { intent: 'general_question', confidence: request ? 0.45 : 0.2, reasons: ['no specific local intent cues matched'] };
    const order: readonly IntentType[] = ['diagnose_bug', 'write_tests', 'review_change', 'refactor', 'implement_feature', 'plan_feature', 'understand_project', 'general_question'];
    const ranked = [...scores.entries()].sort((a, b) => b[1].score - a[1].score || order.indexOf(a[0]) - order.indexOf(b[0]));
    const winner = ranked[0]!;
    const runnerUp = ranked[1]?.[1].score ?? 0;
    const confidence = Math.max(0.5, Math.min(0.99, 0.6 + (winner[1].score - runnerUp) / Math.max(10, winner[1].score * 2)));
    return { intent: winner[0], confidence, reasons: winner[1].reasons };
  }
}
