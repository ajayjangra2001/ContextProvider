import type { CallEdge, DependencyEdge, RetrievalCandidate, RetrievalQuery, RetrievalResult, SymbolRecord } from '../types';
import { estimateTokens } from '../utils/tokens';
import { ContextCache, cacheKey } from './context-cache';
import { KeywordSearch, type KeywordSearchDocument } from './keyword-search';
import { RelevanceRanker, type RelevanceSignals, type RelevanceWeights } from './relevance-ranker';
import { SemanticSearch, type SemanticSource } from './semantic-search';
import { SymbolSearch } from './symbol-search';

export interface HybridSourceWeights { readonly keywordSearch: number; readonly symbolSearch: number; readonly semanticSearch: number; readonly graphSearch: number; }
export interface HybridSearchInput {
  readonly query: RetrievalQuery;
  readonly documents: readonly KeywordSearchDocument[];
  readonly symbols: readonly SymbolRecord[];
  readonly semanticSources?: readonly SemanticSource[];
  readonly dependencyEdges?: readonly DependencyEdge[];
  readonly callEdges?: readonly CallEdge[];
  readonly activeFilePath?: string;
  readonly rankingSignals?: ReadonlyMap<string, RelevanceSignals>;
  readonly weights?: Partial<RelevanceWeights> & Partial<HybridSourceWeights>;
}
export interface HybridSearchOptions { readonly limit?: number; readonly cache?: ContextCache; }
const RRF_K = 60;

/** Reciprocal-rank fusion across local text, symbol, embedding, and graph matches. */
export class HybridSearch {
  private readonly keyword = new KeywordSearch();
  private readonly symbol = new SymbolSearch();
  private readonly semantic: SemanticSearch;
  private readonly ranker = new RelevanceRanker();
  public constructor(private readonly options: HybridSearchOptions = {}) { this.semantic = new SemanticSearch(options.cache); }

  public async search(input: HybridSearchInput): Promise<RetrievalResult> {
    const key = cacheKey({ query: input.query, activeFilePath: input.activeFilePath, documentIds: input.documents.map((d) => [d.id, d.path, d.content]), symbolIds: input.symbols.map((s) => s.id), semanticIds: input.semanticSources?.map((s) => [s.id, s.path, s.content]), dependencies: input.dependencyEdges, calls: input.callEdges });
    const cached = await this.options.cache?.get(key);
    if (cached) return cached;
    const weights: HybridSourceWeights = { keywordSearch: 1, symbolSearch: 1.2, semanticSearch: 1, graphSearch: 0.7, ...input.weights };
    const [keywordResults, symbolResults, semanticResults] = await Promise.all([
      Promise.resolve(this.keyword.search(input.query, input.documents)),
      Promise.resolve(this.symbol.search(input.query.text, input.symbols, { languageIds: input.query.languageIds, paths: input.query.paths, limit: input.query.limit })),
      this.semantic.search(input.query.text, input.semanticSources ?? [])
    ]);
    const matchedPaths = new Set([...keywordResults, ...symbolResults].flatMap((candidate) => candidate.evidence.map((e) => normalize(e.path))));
    for (const filePath of input.query.paths ?? []) matchedPaths.add(normalize(filePath));
    const matchedSymbolIds = new Set(symbolResults.flatMap((candidate) => candidate.evidence.flatMap((e) => e.symbolId ? [e.symbolId] : [])));
    const graphResults = graphCandidates(input.query, input.dependencyEdges ?? [], input.callEdges ?? [], matchedPaths, matchedSymbolIds);
    const lists = [keywordResults, symbolResults, semanticResults, graphResults];
    const sourceWeights = [weights.keywordSearch, weights.symbolSearch, weights.semanticSearch, weights.graphSearch];
    const merged = new Map<string, { candidate: RetrievalCandidate; score: number; channels: { keyword: number; symbol: number; semantic: number; graph: number } }>();
    for (let listIndex = 0; listIndex < lists.length; listIndex++) {
      const list = lists[listIndex] ?? [];
      for (let rank = 0; rank < list.length; rank++) {
        const candidate = list[rank]!;
        const identity = candidate.evidence.map((e) => `${e.path}\0${e.symbolId ?? ''}\0${e.startLine ?? ''}`).sort().join('|') || candidate.id;
        const entry = merged.get(identity) ?? { candidate, score: 0, channels: { keyword: 0, symbol: 0, semantic: 0, graph: 0 } };
        const rrf = (sourceWeights[listIndex] ?? 1) / (RRF_K + rank + 1);
        entry.score += rrf;
        const channel = (['keyword', 'symbol', 'semantic', 'graph'] as const)[listIndex];
        if (channel) entry.channels[channel] += rrf;
        if (candidate.content.length > entry.candidate.content.length) entry.candidate = candidate;
        entry.candidate = { ...entry.candidate, evidence: dedupeEvidence([...entry.candidate.evidence, ...candidate.evidence]) };
        merged.set(identity, entry);
      }
    }
    const entries = [...merged.entries()];
    const max = Math.max(1e-12, ...entries.map(([, entry]) => entry.score));
    const maxChannel = (channel: 'keyword' | 'symbol' | 'semantic' | 'graph'): number => Math.max(1e-12, ...entries.map(([, entry]) => entry.channels[channel]));
    const combined = entries.map(([, entry]) => ({ ...entry.candidate, relevanceScore: entry.score / max }));
    const signalMap = new Map(entries.map(([, entry]) => [entry.candidate.id, {
      keyword: entry.channels.keyword / maxChannel('keyword'), symbol: entry.channels.symbol / maxChannel('symbol'), semantic: entry.channels.semantic / maxChannel('semantic'),
      dependencyProximity: entry.channels.graph / maxChannel('graph'),
      activeFileProximity: input.activeFilePath && entry.candidate.evidence.some((e) => normalize(e.path) === normalize(input.activeFilePath!)) ? 1 : 0,
      testRelationship: entry.candidate.sourceKind === 'test' ? 1 : 0, recency: 0, architecture: entry.candidate.sourceKind === 'architecture' ? 1 : 0,
      ...input.rankingSignals?.get(entry.candidate.id)
    }]));
    const factorWeights = input.weights ? Object.fromEntries(Object.entries(input.weights).filter(([name]) => ['semantic', 'keyword', 'symbol', 'dependencyProximity', 'activeFileProximity', 'testRelationship', 'recency', 'architecture'].includes(name))) as Partial<RelevanceWeights> : {};
    const results = this.ranker.rank(combined, signalMap, factorWeights).slice(0, this.options.limit ?? input.query.limit ?? 20);
    const result: RetrievalResult = {
      results,
      summary: results.length ? `Found ${results.length} relevant local result${results.length === 1 ? '' : 's'} for “${input.query.text}”.` : `No local results found for “${input.query.text}”.`,
      nextBestActions: results.length ? ['Refine the query with a symbol or path.', 'Review the cited file locations.'] : ['Try a broader keyword or symbol name.', 'Check that the workspace index is up to date.']
    };
    await this.options.cache?.set(key, result);
    return result;
  }

  public invalidatePaths(paths: readonly string[]): Promise<void> { return this.options.cache?.invalidatePaths(paths) ?? Promise.resolve(); }
}

function graphCandidates(query: RetrievalQuery, dependencies: readonly DependencyEdge[], calls: readonly CallEdge[], paths: ReadonlySet<string>, symbols: ReadonlySet<string>): RetrievalCandidate[] {
  const candidates: RetrievalCandidate[] = dependencies.filter((edge) => paths.has(normalize(edge.fromPath)) || paths.has(normalize(edge.toPath))).map((edge, index) => {
    const content = `${edge.fromPath} ${edge.kind} ${edge.toPath}${edge.symbolNames.length ? ` (${edge.symbolNames.join(', ')})` : ''}`;
    return { id: `graph:dependency:${index}:${edge.fromPath}:${edge.toPath}`, content, evidence: [{ path: edge.fromPath, evidenceType: 'dependency' }, { path: edge.toPath, evidenceType: 'dependency' }], relevanceScore: 1, sourceKind: 'dependency', tokenEstimate: estimateTokens(content) };
  });
  for (const [index, edge] of calls.entries()) {
    if (!symbols.has(edge.callerSymbolId) && !query.text.toLocaleLowerCase().includes(edge.calleeName.toLocaleLowerCase())) continue;
    const content = `${edge.calleeName} called at ${edge.location.path}:${edge.location.startLine}`;
    candidates.push({ id: `graph:call:${index}:${edge.callerSymbolId}`, content, evidence: [{ path: edge.location.path, startLine: edge.location.startLine, endLine: edge.location.endLine, symbolId: edge.callerSymbolId, evidenceType: 'dependency' }], relevanceScore: 1, sourceKind: 'dependency', tokenEstimate: estimateTokens(content) });
  }
  return candidates;
}
function dedupeEvidence(items: readonly RetrievalCandidate['evidence'][number][]): RetrievalCandidate['evidence'][number][] { return [...new Map(items.map((item) => [`${item.path}\0${item.symbolId ?? ''}\0${item.startLine ?? ''}\0${item.evidenceType}`, item])).values()]; }
function normalize(value: string): string { return value.replace(/\\/g, '/').toLowerCase(); }
