import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { RetrievalCandidate, RetrievalResult } from '../types';
import { hashContent } from '../utils/hash';
import { isSafeWorkspaceRelativePath } from '../utils/paths';
import { redactSecrets } from '../utils/redaction';

interface CacheSnapshot { version: 1; results: Record<string, CacheEntry>; embeddings: Record<string, readonly number[]>; }
interface CacheEntry { readonly result: RetrievalResult; readonly paths: readonly string[]; readonly storedAt: number; }
export interface ContextCacheOptions { readonly filePath?: string; readonly ttlMs?: number; readonly maxEntries?: number; readonly maxEmbeddings?: number; readonly onCacheResult?: (hit: boolean) => void; }

/** Query and embedding cache; persisted candidate snippets are bounded to avoid copying whole files. */
export class ContextCache {
  private readonly results = new Map<string, CacheEntry>();
  private readonly embeddings = new Map<string, readonly number[]>();
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  public constructor(private readonly options: ContextCacheOptions = {}) {}

  public async get(key: string): Promise<RetrievalResult | undefined> {
    await this.load();
    if (key.length > 256) { this.options.onCacheResult?.(false); return undefined; }
    const entry = this.results.get(key);
    if (!entry) { this.options.onCacheResult?.(false); return undefined; }
    if (Date.now() - entry.storedAt > safeInteger(this.options.ttlMs, 5 * 60_000, 1_000, 86_400_000)) { this.results.delete(key); await this.persist(); this.options.onCacheResult?.(false); return undefined; }
    this.options.onCacheResult?.(true);
    return entry.result;
  }
  public async set(key: string, result: RetrievalResult): Promise<void> {
    if (key.length > 256) return;
    await this.load();
    const safeResult = { ...result, summary: redactSecrets(result.summary).slice(0, 2_000), nextBestActions: result.nextBestActions.slice(0, 20).map((action) => redactSecrets(action).slice(0, 1_000)), results: result.results.slice(0, 30).map(boundCandidateContent) };
    const paths = [...new Set(safeResult.results.flatMap((c) => c.evidence.map((e) => e.path)))];
    this.results.set(key, { result: safeResult, paths, storedAt: Date.now() });
    this.trim(); await this.persist();
  }
  public async invalidatePaths(paths: readonly string[]): Promise<void> {
    await this.load();
    const changed = new Set(paths.map(normalize));
    for (const [key, entry] of this.results) if (entry.paths.some((p) => changed.has(normalize(p)))) this.results.delete(key);
    await this.persist();
  }
  public async clear(): Promise<void> { this.results.clear(); this.embeddings.clear(); this.loaded = true; await this.persist(); }
  public async getEmbedding(contentHash: string): Promise<readonly number[] | undefined> { await this.load(); return this.embeddings.get(contentHash); }
  public async setEmbedding(contentHash: string, vector: readonly number[]): Promise<void> {
    await this.setEmbeddings([{ contentHash, vector }]);
  }
  public async setEmbeddings(entries: readonly { readonly contentHash: string; readonly vector: readonly number[] }[]): Promise<void> {
    const valid = entries.filter(({ contentHash, vector }) => /^[a-f0-9]{64}$/i.test(contentHash) && vector.length > 0 && vector.length <= 1_024 && vector.every(Number.isFinite));
    if (valid.length === 0) return;
    await this.load();
    for (const { contentHash, vector } of valid) this.embeddings.set(contentHash, [...vector]);
    while (this.embeddings.size > safeInteger(this.options.maxEmbeddings, 256, 1, 1_024)) this.embeddings.delete(this.embeddings.keys().next().value as string);
    await this.persist();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.options.filePath) return;
    try {
      if ((await fs.stat(this.options.filePath)).size > 32 * 1024 * 1024) return;
      const parsed: unknown = JSON.parse(await fs.readFile(this.options.filePath, 'utf8'));
      if (!isSnapshot(parsed)) return;
      for (const [key, value] of Object.entries(parsed.results).slice(-safeInteger(this.options.maxEntries, 128, 1, 1_024))) if (key.length <= 256 && isEntry(value)) this.results.set(key, value);
      for (const [key, vector] of Object.entries(parsed.embeddings).slice(-safeInteger(this.options.maxEmbeddings, 256, 1, 1_024))) if (/^[a-f0-9]{64}$/i.test(key) && Array.isArray(vector) && vector.length <= 1_024 && vector.every((n) => typeof n === 'number' && Number.isFinite(n))) this.embeddings.set(key, vector);
    } catch (error) { if (!isMissing(error)) { this.results.clear(); this.embeddings.clear(); } }
  }
  private trim(): void { const max = safeInteger(this.options.maxEntries, 128, 1, 1_024); while (this.results.size > max) { const oldest = this.results.keys().next().value as string | undefined; if (oldest === undefined) break; this.results.delete(oldest); } }
  private async persist(): Promise<void> {
    if (!this.options.filePath) return;
    const operation = async (): Promise<void> => {
      const filePath = this.options.filePath!;
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const snapshot: CacheSnapshot = { version: 1, results: Object.fromEntries(this.results), embeddings: Object.fromEntries(this.embeddings) };
      const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      try { await fs.writeFile(temp, JSON.stringify(snapshot), { flag: 'w' }); await fs.rename(temp, filePath); }
      catch (error) { await fs.rm(temp, { force: true }).catch(() => undefined); throw error; }
    };
    const task = this.queue.then(operation, operation); this.queue = task.then(() => undefined, () => undefined); await task;
  }
}

function boundCandidateContent(candidate: RetrievalCandidate): RetrievalCandidate {
  const content = redactSecrets(candidate.content).slice(0, 1_500);
  const evidence = candidate.evidence.filter((item) => isSafeWorkspaceRelativePath(item.path)).slice(0, 20);
  return { ...candidate, id: candidate.id.slice(0, 1_024), content, evidence, tokenEstimate: Math.max(0, Math.min(100_000, candidate.tokenEstimate)) };
}
function safeInteger(value: number | undefined, fallback: number, min: number, max: number): number { return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value!)) : fallback; }
function normalize(value: string): string { return value.replace(/\\/g, '/').toLowerCase(); }
function isSnapshot(value: unknown): value is CacheSnapshot { return typeof value === 'object' && value !== null && 'version' in value && value.version === 1 && 'results' in value && typeof value.results === 'object' && 'embeddings' in value && typeof value.embeddings === 'object'; }
function isEntry(value: unknown): value is CacheEntry { return typeof value === 'object' && value !== null && 'result' in value && 'paths' in value && Array.isArray(value.paths) && 'storedAt' in value && typeof value.storedAt === 'number'; }
function isMissing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'; }
export function cacheKey(value: unknown): string { return hashContent(JSON.stringify(value)); }
