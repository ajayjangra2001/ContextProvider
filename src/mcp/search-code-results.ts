import type { EvidenceReference, SymbolRecord } from '../types';
import type { IndexSnapshot } from '../indexing/index-serializer';
import { MAX_RETRIEVAL_RESULTS } from '../constants';
import { matchesWorkspacePath, normalizePath } from '../utils/paths';
import { readLineExcerpt } from './local-file-evidence';
import type { McpResponseEnvelope, SearchCodeInput } from './tool-schemas';

interface SymbolCandidate {
  readonly key: string;
  readonly kind: 'symbol';
  readonly path: string;
  readonly startLine: number;
  readonly symbol: SymbolRecord;
  readonly score: number;
  readonly matchedTerms: readonly string[];
  readonly evidence: EvidenceReference;
}

interface FileCandidate {
  readonly key: string;
  readonly kind: 'file';
  readonly path: string;
  readonly score: number;
  readonly matchedTerms: readonly string[];
  readonly evidence: EvidenceReference;
}

type SearchCandidate = SymbolCandidate | FileCandidate;

export async function buildSearchCodeResponse(
  snapshot: IndexSnapshot,
  input: SearchCodeInput,
  workspaceRoot?: string,
  signal?: AbortSignal
): Promise<McpResponseEnvelope> {
  throwIfAborted(signal);
  const terms = termsOf(input.query).slice(0, 32);
  const candidates = collectCandidates(snapshot, input, terms, signal);
  const selected: SearchCandidate[] = [];
  for (const candidate of candidates.items) {
    if (selected.some((item) => item.key === candidate.key)) continue;
    selected.push(candidate);
    if (selected.length >= input.limit) break;
  }
  const results = await Promise.all(selected.map(async (candidate, evidenceIndex) => {
    throwIfAborted(signal);
    const excerpt = workspaceRoot ? await readLineExcerpt(workspaceRoot, candidate.path, candidate.kind === 'symbol' ? candidate.startLine : 1, 3, signal) : undefined;
    return {
      path: candidate.path,
      symbol: candidate.kind === 'symbol'
        ? { name: candidate.symbol.name, qualifiedName: candidate.symbol.qualifiedName, kind: candidate.symbol.kind }
        : null,
      signature: candidate.kind === 'symbol' ? bounded(candidate.symbol.signature, 400) : null,
      excerpt: excerpt ?? null,
      matchReason: `Matched indexed ${candidate.kind} fields: ${candidate.matchedTerms.join(', ')}.`,
      evidenceIndex
    };
  }));
  const evidence = selected.map((candidate) => candidate.evidence);
  const truncated = candidates.totalMatches > selected.length;
  return {
    summary: `${results.length} bounded local result(s)${truncated ? ` from ${candidates.totalMatches} matching candidates` : ''}.`,
    evidence,
    constraints: ['Results use local indexed metadata and short, redacted excerpts; full file contents are not returned.'],
    nextBestActions: truncated ? ['Narrow with a path or language filter.', 'Search a distinctive symbol name.'] : [],
    data: {
      results,
      resultCount: results.length,
      totalMatches: candidates.totalMatches,
      truncated,
      ...(truncated ? { followUpOptions: ['Narrow with a path or language filter.', 'Search a distinctive symbol name.'] } : {})
    }
  };
}

function collectCandidates(
  snapshot: IndexSnapshot,
  input: SearchCodeInput,
  terms: readonly string[],
  signal?: AbortSignal
): { readonly items: readonly SearchCandidate[]; readonly totalMatches: number } {
  const perKindLimit = Math.min(MAX_RETRIEVAL_RESULTS, input.limit * 2);
  const symbols: SymbolCandidate[] = [];
  const matchingSymbolPaths = new Set<string>();
  let totalMatches = 0;
  let scanned = 0;
  for (const symbol of values(snapshot.symbols)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    if (input.languageIds?.length && !input.languageIds.includes(symbol.languageId)) continue;
    if (input.paths?.length && !input.paths.some((filter) => matchesWorkspacePath(symbol.filePath, filter))) continue;
    const fields = `${symbol.name} ${symbol.qualifiedName} ${symbol.signature ?? ''} ${symbol.documentationSummary ?? ''} ${symbol.filePath}`.toLowerCase();
    const match = score(fields, terms, input.query);
    if (!match) continue;
    totalMatches += 1;
    matchingSymbolPaths.add(normalizePath(symbol.filePath));
    addTop(symbols, {
      key: `symbol:${symbol.id}`,
      kind: 'symbol',
      path: symbol.filePath,
      startLine: symbol.location.startLine,
      symbol,
      score: match.score,
      matchedTerms: match.terms,
      evidence: {
        path: symbol.filePath, startLine: symbol.location.startLine, endLine: symbol.location.endLine,
        symbolId: symbol.id, evidenceType: 'source'
      }
    }, perKindLimit);
  }
  const files: FileCandidate[] = [];
  for (const file of values(snapshot.files)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    if (input.languageIds?.length && !input.languageIds.includes(file.languageId)) continue;
    if (input.paths?.length && !input.paths.some((filter) => matchesWorkspacePath(file.path, filter))) continue;
    if (matchingSymbolPaths.has(normalizePath(file.path))) continue;
    const match = score(`${file.path} ${file.fileName} ${file.languageId}`.toLowerCase(), terms, input.query);
    if (!match) continue;
    totalMatches += 1;
    addTop(files, {
      key: `file:${normalizePath(file.path)}`,
      kind: 'file',
      path: file.path,
      score: match.score,
      matchedTerms: match.terms,
      evidence: { path: file.path, evidenceType: 'source' }
    }, perKindLimit);
  }
  return {
    items: [...symbols, ...files].sort((left, right) => right.score - left.score || left.path.localeCompare(right.path) || left.key.localeCompare(right.key)).slice(0, MAX_RETRIEVAL_RESULTS),
    totalMatches
  };
}

function addTop<T extends SearchCandidate>(items: T[], candidate: T, maximum: number): void {
  let index = 0;
  while (index < items.length) {
    const current = items[index]!;
    if (current.score < candidate.score || (current.score === candidate.score && current.path.localeCompare(candidate.path) > 0)) break;
    index += 1;
  }
  if (index >= maximum) return;
  items.splice(index, 0, candidate);
  if (items.length > maximum) items.pop();
}

function score(description: string, terms: readonly string[], query: string): { score: number; terms: string[] } | undefined {
  const matches = terms.filter((term) => description.includes(term));
  if (!matches.length) return undefined;
  const exactPhraseBoost = query.trim().length > 2 && description.includes(query.toLowerCase().trim()) ? 2 : 0;
  return { score: matches.length + exactPhraseBoost, terms: matches.slice(0, 8) };
}

function termsOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9_$.-]+/).filter((term) => term.length > 1);
}

function* values<T>(table: Record<string, T>): Iterable<T> {
  for (const key in table) if (Object.hasOwn(table, key)) {
    const value = table[key];
    if (value !== undefined) yield value;
  }
}

function bounded(value: string | undefined, max: number): string | null {
  if (!value) return null;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled.');
}
