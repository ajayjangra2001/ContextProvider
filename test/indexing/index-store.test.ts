import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonIndexStore } from '../../src/indexing/index-store';
import { MAX_INDEX_SERIALIZED_BYTES } from '../../src/indexing/index-serializer';
import type { FileRecord, ReferenceRecord, SymbolRecord } from '../../src/types';

let root: string;
let indexPath: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-index-')); indexPath = path.join(root, '.contextprovider', 'index.json'); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function fileRecord(filePath: string): FileRecord {
  return { path: filePath, workspaceRelativePath: filePath, absolutePath: path.join(root, filePath), fileName: path.basename(filePath), extension: '.ts', languageId: 'typescript', contentHash: 'a'.repeat(64), sizeBytes: 2, lastModifiedAt: '2026-01-01T00:00:00.000Z', indexedAt: '2026-01-01T00:00:00.000Z', isGenerated: false };
}
function symbol(id: string, filePath: string): SymbolRecord {
  return { id, filePath, name: id, qualifiedName: id, kind: 'function', languageId: 'typescript', location: { path: filePath, startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 }, exported: true, decorators: [], dependencies: [], testRelationships: [] };
}

describe('JsonIndexStore', () => {
  it('persists metadata and symbols across a store restart and supports lookups', async () => {
    const store = new JsonIndexStore({ filePath: indexPath });
    await store.upsertFiles([fileRecord('src/a.ts')]);
    await store.upsertSymbols([symbol('Alpha', 'src/a.ts')]);
    expect(await store.searchSymbolsByName('alph')).toHaveLength(1);
    const restarted = new JsonIndexStore({ filePath: indexPath });
    expect(await restarted.getFileByPath('src/a.ts')).toMatchObject({ contentHash: 'a'.repeat(64) });
    expect((await restarted.getStatus()).state).toBe('ready');
  });

  it('recovers from corrupt and incompatible schema files', async () => {
    await mkdir(path.dirname(indexPath), { recursive: true });
    await writeFile(indexPath, '{ broken');
    const reasons: string[] = [];
    const store = new JsonIndexStore({ filePath: indexPath, onRecovery: (reason) => reasons.push(reason) });
    expect((await store.getStatus()).state).toBe('not-initialized');
    expect(reasons).toHaveLength(1);
    expect((await readFile(indexPath, 'utf8')).trim()).not.toBe('{ broken');
    await writeFile(indexPath, JSON.stringify({ metadata: { schemaVersion: 999 } }));
    const mismatch = new JsonIndexStore({ filePath: indexPath });
    expect((await mismatch.getStatus()).state).toBe('not-initialized');
  });

  it('recovers from an oversized index without reading it into memory', async () => {
    await mkdir(path.dirname(indexPath), { recursive: true });
    await writeFile(indexPath, '');
    await truncate(indexPath, MAX_INDEX_SERIALIZED_BYTES + 1);
    const reasons: string[] = [];
    const store = new JsonIndexStore({ filePath: indexPath, onRecovery: (reason) => reasons.push(reason) });
    expect((await store.getStatus()).state).toBe('not-initialized');
    expect(reasons).toContain('Index exceeds the supported size limit.');
    expect((await readFile(indexPath, 'utf8')).length).toBeLessThan(MAX_INDEX_SERIALIZED_BYTES);
  });

  it('serializes concurrent writes from independent store instances', async () => {
    const first = new JsonIndexStore({ filePath: indexPath });
    const second = new JsonIndexStore({ filePath: indexPath });
    await Promise.all([first.upsertFiles([fileRecord('a.ts')]), second.upsertFiles([fileRecord('b.ts')])]);
    expect((await new JsonIndexStore({ filePath: indexPath }).getFiles()).map((f) => f.path).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('removes references that resolve to symbols deleted with their file', async () => {
    const store = new JsonIndexStore({ filePath: indexPath });
    const reference: ReferenceRecord = {
      id: 'ref-caller-target', targetName: 'Target', sourcePath: 'src/caller.ts',
      location: { path: 'src/caller.ts', startLine: 3, startColumn: 0, endLine: 3, endColumn: 6 },
      kind: 'call', resolvedSymbolId: 'target-symbol'
    };
    await store.upsertFiles([fileRecord('src/target.ts'), fileRecord('src/caller.ts')]);
    await store.upsertSymbols([symbol('target-symbol', 'src/target.ts')]);
    await store.upsertReferences([reference]);
    expect(await store.getReferencesBySymbol('target-symbol')).toHaveLength(1);
    await store.upsertAnalysis({
      file: fileRecord('src/target.ts'), symbols: [symbol('target-symbol', 'src/target.ts')], references: [],
      imports: [], exports: [], dependencyEdges: [], callEdges: [], relationships: [], diagnostics: []
    });
    expect(await store.getReferencesBySymbol('target-symbol')).toHaveLength(1);
    await store.removeFiles(['src/target.ts']);
    expect(await store.getReferencesBySymbol('target-symbol')).toHaveLength(0);
  });

  it('rejects prototype-sensitive IDs and redacts credentials from stored symbol snippets', async () => {
    const store = new JsonIndexStore({ filePath: indexPath });
    await expect(store.upsertSymbols([symbol('__proto__', 'src/a.ts')])).rejects.toThrow('unsafe key');
    await store.upsertSymbols([{ ...symbol('Safe', 'src/a.ts'), signature: 'connect(password=super-secret)' }]);
    const contents = await readFile(indexPath, 'utf8');
    expect(contents).not.toContain('super-secret');
    expect(contents).toContain('[REDACTED]');
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});
