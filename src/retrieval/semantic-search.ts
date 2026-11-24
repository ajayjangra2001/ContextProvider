import { createHash } from 'node:crypto';
import type { EvidenceReference, RetrievalCandidate } from '../types';
import { estimateTokens } from '../utils/tokens';
import { ContextCache } from './context-cache';
import { redactSecrets } from '../utils/redaction';

export interface SemanticSource {
  readonly id: string;
  readonly path: string;
  readonly content: string;
  readonly symbolId?: string;
  readonly startLine?: number;
  readonly kind?: EvidenceReference['evidenceType'];
}
export interface SemanticChunk extends SemanticSource { readonly endLine?: number; }
export interface EmbeddingProvider { embed(text: string): Promise<readonly number[]>; }
export interface SemanticSearchOptions { readonly limit?: number; readonly chunkSize?: number; readonly embeddingProvider?: EmbeddingProvider; }

/** On-device deterministic hashed n-gram vectors; useful for similarity, not pretrained semantic understanding. */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  public constructor(private readonly dimensions = 256) {}
  public async embed(text: string): Promise<readonly number[]> {
    const dimensions = Number.isSafeInteger(this.dimensions) ? Math.min(1_024, Math.max(16, this.dimensions)) : 256;
    const vector = new Array<number>(dimensions).fill(0);
    const words = text.toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    const features = [...words, ...words.slice(1).map((word, index) => `${words[index]}_${word}`)];
    for (const feature of features) {
      const digest = createHash('sha256').update(feature).digest();
      const slot = digest.readUInt32BE(0) % dimensions;
      vector[slot] = (vector[slot] ?? 0) + ((digest[4]! & 1) ? 1 : -1);
    }
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
    return vector.map((value) => value / norm);
  }
}

export class SemanticSearch {
  private readonly provider: EmbeddingProvider;
  public constructor(private readonly cache?: ContextCache, options: SemanticSearchOptions = {}) { this.provider = options.embeddingProvider ?? new LocalHashEmbeddingProvider(); this.options = options; }
  private readonly options: SemanticSearchOptions;

  public async search(query: string, sources: readonly SemanticSource[]): Promise<RetrievalCandidate[]> {
    if (!query.trim() || query.length > 4_000 || !sources.length || sources.length > 5_000) return [];
    const chunkSize = Number.isSafeInteger(this.options.chunkSize) ? Math.min(5_000, Math.max(100, this.options.chunkSize!)) : 1_600;
    const chunks: SemanticChunk[] = [];
    let sourceCharacters = 0;
    for (const source of sources) {
      if (source.content.length > 100_000 || source.path.length > 1_024) continue;
      sourceCharacters += source.content.length;
      if (sourceCharacters > 10_000_000 || chunks.length >= 20_000) break;
      chunks.push(...chunkSource(source, chunkSize).slice(0, 20_000 - chunks.length));
    }
    const pendingEmbeddings = new Map<string, readonly number[]>();
    const queryVector = await this.embed(query, pendingEmbeddings);
    const scored: { chunk: SemanticChunk; score: number }[] = [];
    for (const chunk of chunks) {
      const vector = await this.embed(chunk.content, pendingEmbeddings);
      const score = cosine(queryVector, vector);
      if (score > 0) scored.push({ chunk, score });
    }
    if (pendingEmbeddings.size) await this.cache?.setEmbeddings([...pendingEmbeddings].map(([contentHash, vector]) => ({ contentHash, vector })));
    return scored.sort((a, b) => b.score - a.score || a.chunk.path.localeCompare(b.chunk.path) || a.chunk.id.localeCompare(b.chunk.id))
      .slice(0, Number.isSafeInteger(this.options.limit) ? Math.min(100, Math.max(0, this.options.limit!)) : 20).map(({ chunk, score }) => {
        const evidence: EvidenceReference = { path: chunk.path, ...(chunk.startLine === undefined ? {} : { startLine: chunk.startLine }), ...(chunk.endLine === undefined ? {} : { endLine: chunk.endLine }), ...(chunk.symbolId ? { symbolId: chunk.symbolId } : {}), evidenceType: chunk.kind ?? 'source' };
        const content = redactSecrets(chunk.content);
        return { id: `semantic:${chunk.id.slice(0, 1_024)}`, content, evidence: [evidence], relevanceScore: score, sourceKind: evidence.evidenceType, tokenEstimate: estimateTokens(content) };
      });
  }

  private async embed(text: string, pendingEmbeddings?: Map<string, readonly number[]>): Promise<readonly number[]> {
    const key = createHash('sha256').update(text).digest('hex');
    const cached = await this.cache?.getEmbedding(key);
    if (cached) return cached;
    const vector = await this.provider.embed(text);
    if (vector.length > 1_024 || vector.some((value) => !Number.isFinite(value))) throw new Error('Embedding provider returned an invalid vector.');
    if (pendingEmbeddings) pendingEmbeddings.set(key, vector);
    else await this.cache?.setEmbedding(key, vector);
    return vector;
  }
}

export function chunkSource(source: SemanticSource, maxCharacters = 1_600): SemanticChunk[] {
  const lines = source.content.split(/\r?\n/);
  const chunks: SemanticChunk[] = [];
  let current: string[] = []; let length = 0; let start = 0;
  const emit = (end: number): void => {
    const content = current.join('\n').trim();
    if (content) chunks.push({ ...source, id: chunks.length ? `${source.id}:${chunks.length}` : source.id, content, startLine: (source.startLine ?? 1) + start, endLine: (source.startLine ?? 1) + end });
    current = []; length = 0; start = end + 1;
  };
  for (let line = 0; line < lines.length; line++) {
    const value = lines[line] ?? '';
    if (current.length && length + value.length + 1 > maxCharacters) emit(line - 1);
    current.push(value); length += value.length + 1;
  }
  if (current.length) emit(lines.length - 1);
  return chunks;
}

function cosine(a: readonly number[], b: readonly number[]): number { const length = Math.min(a.length, b.length); let dot = 0; let aa = 0; let bb = 0; for (let i = 0; i < length; i++) { const av = a[i] ?? 0; const bv = b[i] ?? 0; dot += av * bv; aa += av * av; bb += bv * bv; } return aa && bb ? dot / Math.sqrt(aa * bb) : 0; }
