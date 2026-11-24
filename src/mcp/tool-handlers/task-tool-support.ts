import type { EvidenceReference, IntentType, RetrievalCandidate, TokenBudget } from '../../types';
import { estimateTokens } from '../../utils/tokens';
import { LocalContextRouter } from '../../retrieval/context-router';
import type { McpResponseEnvelope } from '../tool-schemas';

const router = new LocalContextRouter();

export function evidenceFrom(...responses: readonly McpResponseEnvelope[]): EvidenceReference[] {
  return [...new Map(responses.flatMap((response) => response.evidence).map((item) => [evidenceKey(item), item])).values()];
}

export function constraintsFrom(...responses: readonly McpResponseEnvelope[]): string[] {
  return [...new Set(responses.flatMap((response) => response.constraints))];
}

export function packEvidence(intent: IntentType, task: string, evidence: readonly EvidenceReference[], constraints: readonly string[], budget?: Partial<TokenBudget>): { content: string; candidates: readonly RetrievalCandidate[]; actions: readonly string[] } {
  const candidates: RetrievalCandidate[] = evidence.map((item, index) => {
    const content = `${item.evidenceType} evidence: ${item.path}${item.startLine ? `:${item.startLine}${item.endLine && item.endLine !== item.startLine ? `-${item.endLine}` : ''}` : ''}${item.symbolId ? ` (symbol ${item.symbolId})` : ''}`;
    return { id: `evidence:${item.evidenceType}:${item.path}:${item.startLine ?? 0}:${item.symbolId ?? ''}`, content, evidence: [item], relevanceScore: 1 / (index + 1), sourceKind: item.evidenceType, tokenEstimate: estimateTokens(content) };
  });
  const pack = router.buildContextPack(intent, { text: task, intent }, candidates, { maxTokens: budget?.maxTokens ?? 1800, reservedTokens: budget?.reservedTokens ?? 0, ...(budget?.maxCandidates === undefined ? {} : { maxCandidates: budget.maxCandidates }) }, {
    constraints,
    architectureSummary: evidence.some((item) => item.evidenceType === 'architecture') ? 'Architecture evidence is included in constraints.' : 'No indexed architecture evidence was found.'
  });
  return { content: pack.content, candidates, actions: pack.nextBestActions };
}

export function compactSummary(text: string, maxLength = 400): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}

export function dataArray(data: Readonly<Record<string, unknown>>, key: string): readonly Record<string, unknown>[] {
  const value = data[key];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function textValue(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function evidenceKey(item: EvidenceReference): string { return `${item.path}\0${item.startLine ?? ''}\0${item.endLine ?? ''}\0${item.symbolId ?? ''}\0${item.evidenceType}`; }
