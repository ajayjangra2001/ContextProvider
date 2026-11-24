import type { ArchitectureRule, CallEdge, DependencyEdge, DocumentationRecord, ExportRecord, FileRecord, GitHistoryRecord, ImportRecord, ReferenceRecord, SymbolRecord, TestRecord } from '../types';

export const INDEX_SCHEMA_VERSION = 1;
export const MAX_INDEX_SERIALIZED_BYTES = 128 * 1024 * 1024;
const MAX_INDEX_TABLE_ENTRIES = 1_000_000;
export interface IndexSnapshot {
  readonly metadata: { schemaVersion: number; updatedAt?: string };
  files: Record<string, FileRecord>;
  symbols: Record<string, SymbolRecord>;
  references: Record<string, ReferenceRecord>;
  imports: Record<string, ImportRecord>;
  exports: Record<string, ExportRecord>;
  dependencyEdges: Record<string, DependencyEdge>;
  callEdges: Record<string, CallEdge>;
  architectureRules: Record<string, ArchitectureRule>;
  testRecords: Record<string, TestRecord>;
  documentation: Record<string, DocumentationRecord>;
  gitHistory: Record<string, GitHistoryRecord>;
}

export function emptyIndex(): IndexSnapshot {
  return {
    metadata: { schemaVersion: INDEX_SCHEMA_VERSION }, files: {}, symbols: {}, references: {}, imports: {}, exports: {},
    dependencyEdges: {}, callEdges: {}, architectureRules: {}, testRecords: {}, documentation: {}, gitHistory: {}
  };
}

export function serializeIndex(snapshot: IndexSnapshot): string { return `${JSON.stringify(snapshot)}\n`; }

/** Validates the envelope and each table before trusting persisted data. */
export function deserializeIndex(serialized: string): IndexSnapshot {
  if (Buffer.byteLength(serialized, 'utf8') > MAX_INDEX_SERIALIZED_BYTES) throw new Error('Index exceeds the supported size limit.');
  let value: unknown;
  try { value = JSON.parse(serialized) as unknown; }
  catch (cause) { throw new Error('Index JSON is corrupt.', { cause }); }
  if (!isObject(value) || !isObject(value.metadata) || value.metadata.schemaVersion !== INDEX_SCHEMA_VERSION) {
    throw new Error(`Index schema version mismatch (expected ${INDEX_SCHEMA_VERSION}).`);
  }
  const tables = ['files', 'symbols', 'references', 'imports', 'exports', 'dependencyEdges', 'callEdges', 'architectureRules', 'testRecords', 'documentation', 'gitHistory'] as const;
  const snapshot = emptyIndex();
  snapshot.metadata.updatedAt = typeof value.metadata.updatedAt === 'string' ? value.metadata.updatedAt.slice(0, 64) : undefined;
  for (const table of tables) {
    const rawTable = value[table];
    if (!isRecord(rawTable)) throw new Error(`Index table ${table} is missing or invalid.`);
    const entries = Object.entries(rawTable);
    if (entries.length > MAX_INDEX_TABLE_ENTRIES) throw new Error(`Index table ${table} exceeds the entry limit.`);
    const safeEntries = entries.filter(([key, record]) => isSafeRecordKey(key) && isObject(record));
    Object.assign(snapshot[table], Object.fromEntries(safeEntries));
  }
  return snapshot;
}

function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function isRecord(value: unknown): value is Record<string, unknown> { return isObject(value); }
function isSafeRecordKey(key: string): boolean { return key.length > 0 && key.length <= 2_048 && key !== '__proto__' && key !== 'prototype' && key !== 'constructor'; }
