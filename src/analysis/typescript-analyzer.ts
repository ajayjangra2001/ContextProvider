import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import type * as vscode from 'vscode';
import type { DependencyEdge, FileAnalysis, ImportRecord, SymbolRelationship } from '../types';
import { AnalysisError, OperationCancelledError } from '../utils/errors';
import { hashContent } from '../utils/hash';
import { normalizePath, toWorkspaceRelativePath } from '../utils/paths';
import { throwIfCancellationRequested } from '../utils/cancellation';
import type { LanguageAnalyzer } from './analyzer-factory';
import { CallGraph } from './call-graph';
import { ImportResolver } from './import-resolver';
import { extractSymbols, parseDiagnostics } from './symbol-extractor';

export interface TypeScriptAnalyzerOptions {
  readonly workspaceRoot?: string;
  readonly tsConfigPath?: string;
  readonly importResolver?: ImportResolver;
}

const SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const EPOCH = new Date(0).toISOString();
const MAX_ANALYSIS_SOURCE_CHARS = 2_000_000;

/** TypeScript/JavaScript syntax analyzer with local-only metadata output. */
export class TypeScriptAnalyzer implements LanguageAnalyzer {
  public readonly languageId = 'typescript';
  private readonly workspaceRoot: string | undefined;
  private readonly resolverByRoot = new Map<string, ImportResolver>();
  private readonly suppliedResolver: ImportResolver | undefined;

  public constructor(options: TypeScriptAnalyzerOptions = {}) {
    this.workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : undefined;
    this.suppliedResolver = options.importResolver;
    if (this.workspaceRoot) this.resolverByRoot.set(this.workspaceRoot, options.importResolver ?? new ImportResolver(this.workspaceRoot, options.tsConfigPath));
  }

  public canAnalyze(uri: vscode.Uri): boolean {
    return SUPPORTED_EXTENSIONS.has(path.extname(uri.fsPath).toLowerCase());
  }

  public async analyze(document: vscode.TextDocument, cancellationToken: vscode.CancellationToken): Promise<FileAnalysis> {
    throwIfCancellationRequested(cancellationToken);
    if (!this.canAnalyze(document.uri)) throw new AnalysisError(`Unsupported TypeScript/JavaScript file: ${document.uri.fsPath}`);

    const absolutePath = path.resolve(document.uri.fsPath);
    const workspaceRoot = await this.getWorkspaceRoot(document, absolutePath);
    const resolver = this.getResolver(workspaceRoot);
    const relativePath = toWorkspaceRelativePath(absolutePath, workspaceRoot) ?? path.basename(absolutePath);
    const normalizedRelativePath = normalizePath(relativePath);
    let sourceText: string;
    try {
      sourceText = document.getText();
    } catch (cause) {
      throw new AnalysisError(`Cannot read open document metadata for ${normalizedRelativePath}.`, { cause });
    }
    if (sourceText.length > MAX_ANALYSIS_SOURCE_CHARS) throw new AnalysisError('TypeScript analysis skipped because the source exceeds the size limit.');

    const sourceFile = ts.createSourceFile(absolutePath, sourceText, ts.ScriptTarget.Latest, true, scriptKindForPath(absolutePath));
    throwIfCancellationRequested(cancellationToken);
    try {
      const extraction = extractSymbols(sourceFile, normalizedRelativePath, cancellationToken);
      const imports = await resolveImports(extraction.imports, resolver, absolutePath, workspaceRoot, cancellationToken);
      const dependencyEdges = makeDependencyEdges(normalizedRelativePath, imports);
      const importRelationships = makeImportRelationships(imports, extraction.callEdges);
      const relationships = deduplicateRelationships([...extraction.relationships, ...importRelationships]);
      const symbols = attachDependencies(extraction.symbols, relationships);
      const stat = await statIfAvailable(absolutePath);
      throwIfCancellationRequested(cancellationToken);
      const modifiedAt = stat?.mtime.toISOString() ?? EPOCH;
      const file: FileAnalysis['file'] = {
        path: normalizedRelativePath,
        absolutePath,
        workspaceRelativePath: normalizedRelativePath,
        fileName: path.basename(absolutePath),
        extension: path.extname(absolutePath).toLowerCase(),
        languageId: languageIdForPath(absolutePath),
        contentHash: hashContent(sourceText),
        sizeBytes: Buffer.byteLength(sourceText, 'utf8'),
        lastModifiedAt: modifiedAt,
        // Reusing the source timestamp keeps analysis metadata stable for unchanged files.
        indexedAt: modifiedAt,
        isGenerated: /(?:\.generated|\.designer|\.g)\.[^.]+$/i.test(path.basename(absolutePath))
      };
      return {
        file,
        symbols,
        references: extraction.references,
        imports,
        exports: extraction.exports,
        dependencyEdges,
        callEdges: extraction.callEdges,
        relationships,
        diagnostics: parseDiagnostics(sourceFile, normalizedRelativePath)
      };
    } catch (error) {
      if (error instanceof OperationCancelledError || error instanceof AnalysisError) throw error;
      throw new AnalysisError(`TypeScript analysis failed for ${normalizedRelativePath}.`, { cause: error });
    }
  }

  private async getWorkspaceRoot(document: vscode.TextDocument, absolutePath: string): Promise<string> {
    if (this.workspaceRoot) return this.workspaceRoot;
    try {
      const vscodeApi = await import('vscode');
      const folder = vscodeApi.workspace.getWorkspaceFolder(document.uri);
      if (folder) return path.resolve(folder.uri.fsPath);
    } catch {
      // Standalone tests and non-workspace documents fall back to the file directory.
    }
    return path.dirname(absolutePath);
  }

  private getResolver(workspaceRoot: string): ImportResolver {
    let resolver = this.resolverByRoot.get(workspaceRoot);
    if (!resolver) {
      resolver = this.suppliedResolver ?? new ImportResolver(workspaceRoot);
      this.resolverByRoot.set(workspaceRoot, resolver);
    }
    return resolver;
  }
}

/** Creates a call graph from the call edges of one or more analyzed files. */
export function buildCallGraph(analyses: readonly FileAnalysis[]): CallGraph {
  return new CallGraph(analyses.flatMap((analysis) => analysis.callEdges));
}

async function resolveImports(
  imports: readonly ImportRecord[],
  resolver: ImportResolver | undefined,
  containingFile: string,
  workspaceRoot: string,
  cancellationToken: vscode.CancellationToken
): Promise<readonly ImportRecord[]> {
  const resolved: ImportRecord[] = [];
  for (const imported of imports) {
    throwIfCancellationRequested(cancellationToken);
    const absoluteResolvedPath = await resolver?.resolveImport(imported.specifier, containingFile);
    const resolvedPath = absoluteResolvedPath
      ? toWorkspaceRelativePath(absoluteResolvedPath, workspaceRoot)
      : undefined;
    resolved.push({ ...imported, ...(resolvedPath ? { resolvedPath } : {}) });
  }
  return resolved;
}

function makeDependencyEdges(filePath: string, imports: readonly ImportRecord[]): readonly DependencyEdge[] {
  const edges = new Map<string, DependencyEdge>();
  for (const imported of imports) {
    const toPath = imported.resolvedPath ?? imported.specifier;
    const kind: DependencyEdge['kind'] = imported.form === 're-export' ? 're-export'
      : imported.form === 'dynamic' ? 'dynamic-import'
        : imported.form === 'commonjs' ? 'commonjs'
          : imported.resolvedPath ? 'import' : 'package';
    const key = `${filePath}\0${toPath}\0${kind}`;
    const previous = edges.get(key);
    edges.set(key, {
      fromPath: filePath,
      toPath,
      kind,
      symbolNames: [...new Set([...(previous?.symbolNames ?? []), ...imported.importedNames])].sort()
    });
  }
  return [...edges.values()].sort((left, right) => left.toPath.localeCompare(right.toPath) || left.kind.localeCompare(right.kind));
}

function makeImportRelationships(imports: readonly ImportRecord[], calls: FileAnalysis['callEdges']): readonly SymbolRelationship[] {
  const relationships: SymbolRelationship[] = imports.map((imported) => ({
    kind: imported.form === 're-export' ? 're-exports' : 'imports',
    targetName: imported.specifier,
    ...(imported.resolvedPath ? { targetPath: imported.resolvedPath } : {}),
    location: imported.location
  }));
  for (const call of calls) {
    const localName = call.calleeName.split(/[.\[\]]/).filter(Boolean).at(-1);
    if (!localName) continue;
    const imported = imports.find((record) => record.bindings?.some((binding) => binding.localName === localName));
    if (!imported) continue;
    const binding = imported.bindings?.find((item) => item.localName === localName);
    relationships.push({
      kind: 'imports',
      fromSymbolId: call.callerSymbolId,
      targetName: binding?.importedName ?? localName,
      ...(imported.resolvedPath ? { targetPath: imported.resolvedPath } : {}),
      location: call.location
    });
  }
  return relationships;
}

function attachDependencies(
  symbols: FileAnalysis['symbols'],
  relationships: readonly SymbolRelationship[]
): FileAnalysis['symbols'] {
  return symbols.map((symbol) => {
    const dependencies = relationships
      .filter((relationship) => relationship.fromSymbolId === symbol.id)
      .map((relationship) => relationship.toSymbolId ?? relationship.targetPath ?? relationship.targetName);
    return { ...symbol, dependencies: [...new Set([...symbol.dependencies, ...dependencies])].sort() };
  });
}

function deduplicateRelationships(relationships: readonly SymbolRelationship[]): readonly SymbolRelationship[] {
  const unique = new Map<string, SymbolRelationship>();
  for (const relationship of relationships) {
    const key = `${relationship.kind}\0${relationship.fromSymbolId ?? ''}\0${relationship.toSymbolId ?? ''}\0${relationship.targetName}\0${relationship.location.startLine}:${relationship.location.startColumn}`;
    unique.set(key, relationship);
  }
  return [...unique.values()].sort((left, right) => left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn || left.kind.localeCompare(right.kind));
}

async function statIfAvailable(filePath: string): Promise<{ readonly mtime: Date } | undefined> {
  try {
    const stat = await fs.stat(filePath);
    return { mtime: stat.mtime };
  } catch {
    return undefined;
  }
}

function languageIdForPath(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.jsx' ? 'javascriptreact' : extension === '.tsx' ? 'typescriptreact'
    : ['.js', '.mjs', '.cjs'].includes(extension) ? 'javascript' : 'typescript';
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.jsx') return ts.ScriptKind.JSX;
  if (extension === '.tsx') return ts.ScriptKind.TSX;
  if (['.js', '.mjs', '.cjs'].includes(extension)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
