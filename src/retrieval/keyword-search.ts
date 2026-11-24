import type { EvidenceReference, RetrievalCandidate, RetrievalQuery } from '../types';
import { estimateTokens } from '../utils/tokens';
import { redactSecrets } from '../utils/redaction';
import { matchesWorkspacePath } from '../utils/paths';

export interface KeywordSearchDocument {
  readonly id: string;
  readonly path: string;
  readonly content: string;
  readonly name?: string;
  readonly symbolId?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly kind?: EvidenceReference['evidenceType'];
}
export interface KeywordSearchOptions { readonly limit?: number; readonly fuzzy?: boolean; }

/** BM25-style local ranker with exact phrase and bounded edit-distance boosts. */
export class KeywordSearch {
  public search(query: string | RetrievalQuery, documents: readonly KeywordSearchDocument[], options: KeywordSearchOptions = {}): RetrievalCandidate[] {
    const text = typeof query === 'string' ? query : query.text;
    const paths = typeof query === 'string' ? undefined : query.paths;
    if (text.length > 4_000 || documents.length > 20_000) return [];
    const terms = tokenize(text);
    if (!terms.length || !documents.length) return [];
    const indexed: { doc: KeywordSearchDocument; body: string[]; name: string[] }[] = [];
    let indexedCharacters = 0;
    for (const doc of documents) {
      if (paths?.length && !paths.some((filter) => matchesWorkspacePath(doc.path, filter))) continue;
      if (doc.content.length > 100_000 || doc.path.length > 1_024) continue;
      indexedCharacters += doc.content.length;
      if (indexedCharacters > 4_000_000) break;
      indexed.push({ doc, body: tokenize(doc.content), name: tokenize(doc.name ?? '') });
    }
    const averageLength = indexed.reduce((sum, item) => sum + item.body.length, 0) / indexed.length || 1;
    const documentFrequency = new Map<string, number>();
    for (const item of indexed) for (const term of new Set([...item.body, ...item.name])) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    const frequencies = new Map<string, number>();
    for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    const scored = indexed.map(({ doc, body, name }) => {
      const counts = termCounts(body);
      let score = 0;
      for (const [term, queryFrequency] of frequencies) {
        const tf = counts.get(term) ?? 0;
        const df = documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5));
        const k1 = 1.2; const b = 0.75;
        const bm25 = idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * body.length / averageLength));
        score += bm25 * Math.min(queryFrequency, 2);
        if (name.includes(term)) score += 2.25;
        if (options.fuzzy !== false && body.some((token) => isFuzzyMatch(term, token))) score += 0.45;
      }
      if (doc.content.toLocaleLowerCase().includes(text.toLocaleLowerCase())) score += 1.5;
      return { doc, score };
    }).filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path) || a.doc.id.localeCompare(b.doc.id));
    const requestedLimit = options.limit ?? (typeof query === 'string' ? 20 : query.limit ?? 20);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.max(0, Math.min(requestedLimit, 100)) : 20;
    return scored.slice(0, limit).map(({ doc, score }) => toCandidate(doc, score));
  }
}

function toCandidate(doc: KeywordSearchDocument, score: number): RetrievalCandidate {
  const evidence: EvidenceReference = { path: doc.path, ...(doc.startLine === undefined ? {} : { startLine: doc.startLine }), ...(doc.endLine === undefined ? {} : { endLine: doc.endLine }), ...(doc.symbolId ? { symbolId: doc.symbolId } : {}), evidenceType: doc.kind ?? 'source' };
  const content = redactSecrets(doc.content);
  return { id: doc.id.slice(0, 1_024), content, evidence: [evidence], relevanceScore: score, sourceKind: evidence.evidenceType, tokenEstimate: estimateTokens(content) };
}
function tokenize(value: string): string[] { return value.toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []; }
function termCounts(tokens: readonly string[]): Map<string, number> { const map = new Map<string, number>(); for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1); return map; }
function isFuzzyMatch(a: string, b: string): boolean { return a.length >= 4 && b.length >= 4 && Math.abs(a.length - b.length) <= 1 && editDistanceAtMostOne(a, b); }
function editDistanceAtMostOne(a: string, b: string): boolean {
  let i = 0; let j = 0; let edits = 0;
  while (i < a.length && j < b.length) { if (a[i] === b[j]) { i++; j++; continue; } if (++edits > 1) return false; if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; } }
  return edits + (i < a.length || j < b.length ? 1 : 0) <= 1;
}
