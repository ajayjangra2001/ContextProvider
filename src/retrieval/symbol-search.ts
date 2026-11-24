import type { EvidenceReference, LanguageId, RetrievalCandidate, SymbolKind, SymbolRecord } from '../types';
import { estimateTokens } from '../utils/tokens';
import { redactSecrets } from '../utils/redaction';
import { matchesWorkspacePath } from '../utils/paths';

export interface SymbolSearchOptions {
  readonly limit?: number;
  readonly fuzzy?: boolean;
  readonly languageIds?: readonly LanguageId[];
  readonly paths?: readonly string[];
  readonly kinds?: readonly SymbolKind[];
  readonly layer?: string;
  readonly visibility?: 'public' | 'internal' | 'private' | 'protected' | 'all';
}

export class SymbolSearch {
  public search(query: string, symbols: readonly SymbolRecord[], options: SymbolSearchOptions = {}): RetrievalCandidate[] {
    if (query.length > 256 || symbols.length > 100_000) return [];
    const needle = normalize(query);
    if (!needle) return [];
    return symbols.slice(0, 100_000).flatMap((symbol) => {
      if (options.languageIds?.length && !options.languageIds.includes(symbol.languageId)) return [];
      if (options.paths?.length && !options.paths.some((p) => matchesWorkspacePath(symbol.filePath, p))) return [];
      if (options.kinds?.length && !options.kinds.includes(symbol.kind)) return [];
      if (options.layer && !symbol.filePath.replace(/\\/g, '/').split('/').includes(options.layer)) return [];
      if (!matchesVisibility(symbol, options.visibility ?? 'all')) return [];
      const name = normalize(symbol.name); const qualified = normalize(symbol.qualifiedName);
      let score = name === needle ? 10 : qualified === needle ? 9 : name.startsWith(needle) ? 7 : qualified.includes(needle) ? 5 : 0;
      if (!score && options.fuzzy !== false && fuzzy(needle, name)) score = 3;
      if (!score) return [];
      const content = redactSecrets([symbol.signature, symbol.documentationSummary].filter(Boolean).join('\n') || `${symbol.kind} ${symbol.qualifiedName}`).slice(0, 20_000);
      const evidence: EvidenceReference = { path: symbol.filePath, startLine: symbol.location.startLine, endLine: symbol.location.endLine, symbolId: symbol.id, evidenceType: 'source' };
      return [{ id: `symbol:${symbol.id}`, content, evidence: [evidence], relevanceScore: score, sourceKind: 'source' as const, tokenEstimate: estimateTokens(content) }];
    }).sort((a, b) => b.relevanceScore - a.relevanceScore || a.id.localeCompare(b.id)).slice(0, Number.isSafeInteger(options.limit) ? Math.max(0, Math.min(options.limit!, 100)) : 20);
  }
}

function normalize(value: string): string { return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}_]+/gu, ' ').trim(); }
function matchesVisibility(symbol: SymbolRecord, visibility: NonNullable<SymbolSearchOptions['visibility']>): boolean {
  if (visibility === 'all') return true;
  if (visibility === 'public') return symbol.accessModifier === 'public' || symbol.exported;
  if (visibility === 'internal') return symbol.accessModifier === 'internal';
  return symbol.accessModifier === visibility;
}
function fuzzy(query: string, value: string): boolean { return query.length >= 3 && value.length >= 3 && editDistance(query, value) <= Math.max(1, Math.floor(query.length * 0.2)); }
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const next = [i]; for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = next; }
  return prev[b.length] ?? Number.MAX_SAFE_INTEGER;
}
