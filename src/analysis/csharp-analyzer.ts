import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import type {
  AccessModifier, AnalysisDiagnostic, CallEdge, DependencyEdge, ExportRecord, FileAnalysis,
  FileRecord, ImportRecord, ReferenceRecord, SourceLocation, SymbolKind, SymbolRecord, SymbolRelationship
} from '../types';
import { AnalysisError, OperationCancelledError } from '../utils/errors';
import { hashContent } from '../utils/hash';
import { normalizePath, toWorkspaceRelativePath } from '../utils/paths';
import { throwIfCancellationRequested } from '../utils/cancellation';
import { redactSecrets } from '../utils/redaction';
import { ImportResolver } from './import-resolver';
import { createStableSymbolId } from './symbol-extractor';
import { MAX_SYMBOLS_PER_FILE } from '../constants';

interface CSharpToken {
  readonly value: string;
  readonly kind: 'identifier' | 'string' | 'number' | 'punctuation' | 'documentation';
  readonly start: number;
  readonly end: number;
}

interface TypeDraft {
  readonly record: SymbolRecord;
  readonly bodyOpen: number;
  readonly bodyClose: number;
  readonly namespaceName: string;
  readonly typeName: string;
  readonly declarationKind: 'class' | 'record' | 'struct' | 'interface' | 'enum';
  readonly bases: readonly { readonly name: string; readonly index: number; readonly location: SourceLocation }[];
}

interface PendingMember {
  readonly name: string;
  readonly kind: 'method' | 'constructor' | 'property' | 'field';
  readonly startToken: number;
  readonly endToken: number;
  readonly nameToken: number;
  readonly bodyOpen?: number;
  readonly bodyClose?: number;
  readonly signature: string;
  readonly accessModifier: AccessModifier;
  readonly isAsync: boolean;
  readonly isExtensionMethod: boolean;
  readonly isPartial: boolean;
  readonly decorators: readonly string[];
  readonly documentationSummary?: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly namespaceName: string;
}

interface PendingTypeReference {
  readonly fromSymbolId: string;
  readonly name: string;
  readonly location: SourceLocation;
}

export interface ParsedCSharp {
  readonly symbols: readonly SymbolRecord[];
  readonly imports: readonly ImportRecord[];
  readonly exports: readonly ExportRecord[];
  readonly references: readonly ReferenceRecord[];
  readonly callEdges: readonly CallEdge[];
  readonly relationships: readonly SymbolRelationship[];
  readonly diagnostics: readonly AnalysisDiagnostic[];
  readonly namespaces: readonly string[];
}

const EPOCH = new Date(0).toISOString();
const MAX_CSHARP_SOURCE_CHARS = 2_000_000;
const MODIFIERS = new Set([
  'public', 'internal', 'protected', 'private', 'static', 'abstract', 'sealed', 'partial', 'readonly', 'ref',
  'unsafe', 'new', 'file', 'async', 'virtual', 'override', 'extern', 'required', 'volatile', 'const', 'event'
]);
const NON_TYPE_NAMES = new Set([
  'public', 'internal', 'protected', 'private', 'static', 'abstract', 'sealed', 'partial', 'readonly', 'ref', 'unsafe',
  'new', 'file', 'async', 'virtual', 'override', 'extern', 'required', 'volatile', 'const', 'event', 'void', 'var',
  'int', 'uint', 'long', 'ulong', 'short', 'ushort', 'byte', 'sbyte', 'float', 'double', 'decimal', 'bool', 'char',
  'string', 'object', 'dynamic', 'this', 'base', 'return', 'get', 'set', 'init', 'where', 'in', 'out', 'params',
  'ref', 'scoped', 'this', 'true', 'false', 'null'
]);
const BUILTIN_CALLEES = new Set(['if', 'for', 'foreach', 'while', 'switch', 'catch', 'lock', 'using', 'fixed', 'checked', 'unchecked', 'nameof', 'typeof', 'sizeof', 'default', 'when']);

/**
 * Structural C# analyzer based on a lightweight lexer and brace-aware declaration parser.
 * It deliberately avoids invoking external tools and never retains source text after analysis.
 */
export class CSharpAnalyzer {
  public readonly languageId = 'csharp';
  private readonly configuredRoot: string | undefined;
  private resolver: ImportResolver | undefined;

  public constructor(options: { readonly workspaceRoot?: string; readonly importResolver?: ImportResolver } = {}) {
    this.configuredRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : undefined;
    this.resolver = options.importResolver ?? (this.configuredRoot ? new ImportResolver(this.configuredRoot) : undefined);
  }

  public canAnalyze(uri: vscode.Uri): boolean {
    return path.extname(uri.fsPath).toLowerCase() === '.cs';
  }

  public async analyze(document: vscode.TextDocument, cancellationToken: vscode.CancellationToken): Promise<FileAnalysis> {
    throwIfCancellationRequested(cancellationToken);
    if (!this.canAnalyze(document.uri)) throw new AnalysisError(`Unsupported C# file: ${document.uri.fsPath}`);
    const absolutePath = path.resolve(document.uri.fsPath);
    const workspaceRoot = await this.resolveWorkspaceRoot(document, absolutePath);
    const resolver = this.resolver ?? (this.resolver = new ImportResolver(workspaceRoot));
    const relativePath = normalizePath(toWorkspaceRelativePath(absolutePath, workspaceRoot) ?? path.basename(absolutePath));
    let sourceText: string;
    try {
      sourceText = document.getText();
    } catch (cause) {
      throw new AnalysisError(`Cannot read C# document ${relativePath}.`, { cause });
    }
    if (sourceText.length > MAX_CSHARP_SOURCE_CHARS) throw new AnalysisError('C# analysis skipped because the source exceeds the size limit.');

    try {
      const parsed = parseCSharp(sourceText, relativePath, cancellationToken);
      resolver.removeFileNamespaces(absolutePath);
      for (const namespaceName of parsed.namespaces) resolver.registerNamespace(namespaceName, absolutePath);
      const imports = await this.resolveUsingImports(parsed.imports, resolver, absolutePath, workspaceRoot, cancellationToken);
      const dependencyEdges = resolveNamespaceEdges(imports, relativePath, workspaceRoot, resolver);
      const importRelationships: SymbolRelationship[] = imports.map((item) => ({
        kind: 'namespace-dependency',
        targetName: item.specifier,
        ...(item.resolvedPath ? { targetPath: item.resolvedPath } : {}),
        location: item.location
      }));
      const relationships = uniqueRelationships([...parsed.relationships, ...importRelationships]);
      const symbols = attachSymbolDependencies(parsed.symbols, relationships);
      const stat = await fileStat(absolutePath);
      throwIfCancellationRequested(cancellationToken);
      const modifiedAt = stat?.mtime.toISOString() ?? EPOCH;
      const file: FileRecord = {
        path: relativePath,
        absolutePath,
        workspaceRelativePath: relativePath,
        fileName: path.basename(absolutePath),
        extension: '.cs',
        languageId: 'csharp',
        contentHash: hashContent(sourceText),
        sizeBytes: Buffer.byteLength(sourceText, 'utf8'),
        lastModifiedAt: modifiedAt,
        indexedAt: modifiedAt,
        isGenerated: /\.g\.cs$/i.test(absolutePath)
      };
      return {
        file,
        symbols,
        references: parsed.references,
        imports,
        exports: parsed.exports,
        dependencyEdges,
        callEdges: parsed.callEdges,
        relationships,
        diagnostics: parsed.diagnostics
      };
    } catch (error) {
      if (error instanceof OperationCancelledError || error instanceof AnalysisError) throw error;
      throw new AnalysisError(`C# analysis failed for ${relativePath}.`, { cause: error });
    }
  }

  private async resolveWorkspaceRoot(document: vscode.TextDocument, absolutePath: string): Promise<string> {
    if (this.configuredRoot) return this.configuredRoot;
    try {
      const vscodeApi = await import('vscode');
      const folder = vscodeApi.workspace.getWorkspaceFolder(document.uri);
      if (folder) return path.resolve(folder.uri.fsPath);
    } catch {
      // Standalone documents use their containing directory as a local root.
    }
    return path.dirname(absolutePath);
  }

  private async resolveUsingImports(
    imports: readonly ImportRecord[],
    resolver: ImportResolver,
    absolutePath: string,
    workspaceRoot: string,
    token: vscode.CancellationToken
  ): Promise<readonly ImportRecord[]> {
    const resolved: ImportRecord[] = [];
    for (const item of imports) {
      throwIfCancellationRequested(token);
      const knownFiles = resolver.resolveNamespace(item.specifier);
      const match = knownFiles.find((file) => normalizePath(file) !== normalizePath(absolutePath));
      const relative = match ? toWorkspaceRelativePath(match, workspaceRoot) : undefined;
      resolved.push({ ...item, ...(relative ? { resolvedPath: relative } : {}) });
    }
    return resolved;
  }
}

/** Parses C# source into records without a Roslyn process or a retained source cache. */
export function parseCSharp(sourceText: string, filePath: string, cancellationToken?: vscode.CancellationToken): ParsedCSharp {
  if (sourceText.length > MAX_CSHARP_SOURCE_CHARS) throw new AnalysisError('C# analysis skipped because the source exceeds the size limit.');
  const normalizedPath = normalizePath(filePath);
  const lexed = tokenize(sourceText, normalizedPath, cancellationToken);
  const { pairs, diagnostics: pairingDiagnostics } = pairDelimiters(lexed.tokens, sourceText, normalizedPath);
  const parser = new CSharpStructureParser(sourceText, normalizedPath, lexed.tokens, pairs, cancellationToken);
  const parsed = parser.parse();
  return { ...parsed, diagnostics: [...lexed.diagnostics, ...pairingDiagnostics, ...parsed.diagnostics] };
}

class CSharpStructureParser {
  private readonly symbols: SymbolRecord[] = [];
  private readonly typeDrafts: TypeDraft[] = [];
  private readonly memberDrafts: PendingMember[] = [];
  private readonly imports: ImportRecord[] = [];
  private readonly exports: ExportRecord[] = [];
  private readonly references: ReferenceRecord[] = [];
  private readonly relationships: SymbolRelationship[] = [];
  private readonly diagnostics: AnalysisDiagnostic[] = [];
  private readonly pendingTypeReferences: PendingTypeReference[] = [];
  private readonly namespaces = new Set<string>();
  private readonly declarationParenTokens = new Set<number>();
  private readonly lineStarts: number[] = [0];
  private nodeChecks = 0;

  public constructor(
    private readonly sourceText: string,
    private readonly filePath: string,
    private readonly tokens: readonly CSharpToken[],
    private readonly pairs: ReadonlyMap<number, number>,
    private readonly cancellationToken?: vscode.CancellationToken
  ) {
    for (let offset = 0; offset < sourceText.length; offset += 1) if (sourceText[offset] === '\n') this.lineStarts.push(offset + 1);
  }

  public parse(): ParsedCSharp {
    this.parseRegion(0, this.tokens.length, '', undefined, undefined);
    this.resolveTypeRelationships();
    this.extractCallsAndBodyTypes();
    return {
      symbols: mergePartialSymbols(this.symbols),
      imports: this.imports.sort(compareByLocation),
      exports: this.exports.sort(compareByLocation),
      references: uniqueReferences(this.references),
      callEdges: this.callEdges,
      relationships: uniqueRelationships(this.relationships),
      diagnostics: this.diagnostics,
      namespaces: [...this.namespaces].sort()
    };
  }

  private parseRegion(start: number, end: number, currentNamespace: string, containerId: string | undefined, containerTypeName: string | undefined): void {
    let index = start;
    let activeNamespace = currentNamespace;
    while (index < end) {
      this.checkCancellation();
      if (this.tokens[index]?.kind === 'documentation') { index += 1; continue; }
      if (this.tokens[index]?.value === ';') { index += 1; continue; }
      const declarationStart = index;
      const attributes = this.readAttributes(index, end);
      index = attributes.nextIndex;
      const modifiers = this.readModifiers(index, end);
      index = modifiers.nextIndex;
      const token = this.tokens[index]?.value;
      if (token === 'namespace') {
        const namespaceParse = this.parseNamespace(index, end, attributes.values, activeNamespace, containerId);
        if (!namespaceParse) { index = declarationStart + 1; continue; }
        if (namespaceParse.bodyOpen !== undefined && namespaceParse.bodyClose !== undefined) {
          this.parseRegion(namespaceParse.bodyOpen + 1, namespaceParse.bodyClose, namespaceParse.namespaceName, namespaceParse.symbolId, undefined);
          index = namespaceParse.bodyClose + 1;
        } else {
          activeNamespace = namespaceParse.namespaceName;
          index = namespaceParse.nextIndex;
        }
        continue;
      }
      if (token === 'using' || token === 'global' && this.tokens[index + 1]?.value === 'using') {
        const usingIndex = token === 'global' ? index + 1 : index;
        const next = this.parseUsing(usingIndex, end);
        index = next > usingIndex ? next : index + 1;
        continue;
      }
      const typeStart = index;
      const typeKeyword = this.tokens[typeStart]?.value;
      if (isTypeKeyword(typeKeyword)) {
        const parsedType = this.parseType(typeStart, end, activeNamespace, containerId, containerTypeName, modifiers.values, attributes.values, declarationStart);
        if (parsedType) {
          if (parsedType.bodyOpen >= 0 && parsedType.bodyClose >= parsedType.bodyOpen && typeKeyword !== 'enum') {
            this.parseRegion(parsedType.bodyOpen + 1, parsedType.bodyClose, activeNamespace, parsedType.record.id, parsedType.typeName);
          }
          index = parsedType.nextIndex;
          continue;
        }
      }
      if (containerId && containerTypeName) {
        const member = this.parseMember(index, end, activeNamespace, containerId, containerTypeName, modifiers.values, attributes.values, declarationStart);
        if (member) { index = member.nextIndex; continue; }
      }
      index = this.skipStatement(index, end);
    }
  }

  private parseNamespace(
    keywordIndex: number,
    end: number,
    attributes: readonly string[],
    parentNamespace: string,
    containerId?: string
  ): { namespaceName: string; symbolId: string; bodyOpen?: number; bodyClose?: number; nextIndex: number } | undefined {
    let delimiter = keywordIndex + 1;
    while (delimiter < end && this.tokens[delimiter]?.value !== ';' && this.tokens[delimiter]?.value !== '{') delimiter += 1;
    if (delimiter >= end) return undefined;
    const declaredName = tokenText(this.tokens, keywordIndex + 1, delimiter).replace(/\s+/g, '');
    const namespaceName = parentNamespace ? `${parentNamespace}.${declaredName}` : declaredName;
    const id = createStableSymbolId(this.filePath, 'namespace', namespaceName);
    const location = this.location(this.tokens[keywordIndex]!.start, this.tokens[delimiter]!.end);
    const existing = this.symbols.find((symbol) => symbol.id === id);
    if (!existing && this.symbols.length < MAX_SYMBOLS_PER_FILE) this.symbols.push(this.makeSymbol({
      id, name: declaredName.split('.').at(-1) ?? declaredName, qualifiedName: namespaceName, kind: 'namespace', location,
      containerId, signature: `namespace ${namespaceName}`, accessModifier: undefined, exported: true, decorators: attributes, documentationSummary: this.documentationBefore(this.tokens[keywordIndex]!.start)
    }));
    this.namespaces.add(namespaceName);
    if (this.tokens[delimiter]?.value === ';') return { namespaceName, symbolId: id, nextIndex: delimiter + 1 };
    const close = this.pairs.get(delimiter);
    if (close === undefined) return { namespaceName, symbolId: id, bodyOpen: delimiter, bodyClose: end - 1, nextIndex: end };
    return { namespaceName, symbolId: id, bodyOpen: delimiter, bodyClose: close, nextIndex: close + 1 };
  }

  private parseUsing(index: number, end: number): number {
    let semicolon = index + 1;
    while (semicolon < end && this.tokens[semicolon]?.value !== ';') {
      const paired = this.pairs.get(semicolon);
      if (paired !== undefined && paired > semicolon) semicolon = paired;
      semicolon += 1;
    }
    if (semicolon >= end) return index + 1;
    const content = this.tokens.slice(index + 1, semicolon);
    const equals = content.findIndex((token) => token.value === '=');
    const isStatic = content[0]?.value === 'static';
    const namespaceTokens = equals >= 0 ? content.slice(equals + 1) : content.slice(isStatic ? 1 : 0);
    const specifier = tokenText(namespaceTokens, 0, namespaceTokens.length).replace(/\s+/g, '');
    if (specifier) {
      const alias = equals >= 0 ? content[0]?.value : undefined;
      const location = this.location(this.tokens[index]!.start, this.tokens[semicolon]!.end);
      this.imports.push({
        sourcePath: this.filePath,
        specifier,
        importedNames: alias ? [alias] : [],
        isTypeOnly: false,
        location,
        form: 'using'
      });
      this.references.push(makeCSharpReference(this.filePath, specifier, location, 'import'));
      this.relationships.push({ kind: 'namespace-dependency', targetName: specifier, location });
    }
    return semicolon + 1;
  }

  private parseType(
    typeIndex: number,
    end: number,
    namespaceName: string,
    containerId: string | undefined,
    containerTypeName: string | undefined,
    modifiers: readonly string[],
    attributes: readonly string[],
    declarationStart: number
  ): { record: SymbolRecord; bodyOpen: number; bodyClose: number; nextIndex: number; typeName: string } | undefined {
    const keyword = this.tokens[typeIndex]?.value;
    if (!isTypeKeyword(keyword)) return undefined;
    let nameIndex = typeIndex + 1;
    if (keyword === 'record' && ['class', 'struct'].includes(this.tokens[nameIndex]?.value ?? '')) nameIndex += 1;
    const nameToken = this.tokens[nameIndex];
    if (!nameToken || nameToken.kind !== 'identifier') return undefined;
    const genericClose = this.tokens[nameIndex + 1]?.value === '<' ? findAngleClose(this.tokens, nameIndex + 1, end) : undefined;
    const nameEnd = genericClose ?? nameIndex;
    const genericText = genericClose !== undefined ? tokenText(this.tokens, nameIndex + 1, genericClose + 1).replace(/\s+/g, '') : '';
    const typeName = `${nameToken.value}${genericText}`;
    const kind: SymbolKind = keyword === 'record' ? 'record' : keyword === 'interface' ? 'interface' : keyword === 'enum' ? 'enum' : keyword === 'struct' ? 'struct' : 'class';
    const qualifiedName = joinQualified(namespaceName, containerTypeName, typeName);
    let bodyOpen = nameEnd + 1;
    while (bodyOpen < end && this.tokens[bodyOpen]?.value !== '{' && this.tokens[bodyOpen]?.value !== ';') {
      const pair = this.pairs.get(bodyOpen);
      if (pair !== undefined && pair > bodyOpen && ['(', '['].includes(this.tokens[bodyOpen]?.value ?? '')) bodyOpen = pair;
      bodyOpen += 1;
    }
    if (bodyOpen >= end) return undefined;
    const bodyClose = this.tokens[bodyOpen]?.value === '{' ? this.pairs.get(bodyOpen) ?? end - 1 : bodyOpen;
    const startOffset = this.tokens[declarationStart]?.start ?? nameToken.start;
    const endOffset = this.tokens[bodyClose]?.end ?? this.tokens[bodyOpen]!.end;
    const signature = tokenText(this.tokens, typeIndex, bodyOpen).trim();
    const accessModifier = accessOf(modifiers, containerId === undefined);
    const isPartial = modifiers.includes('partial');
    const id = createStableSymbolId(isPartial ? '' : this.filePath, kind, qualifiedName, isPartial ? '' : signature);
    const record = this.makeSymbol({
      id, name: nameToken.value, qualifiedName, kind, location: this.location(startOffset, endOffset), containerId,
      signature, accessModifier, exported: accessModifier === 'public', decorators: attributes,
      documentationSummary: this.documentationBefore(startOffset), isPartial
    });
    if (this.symbols.length < MAX_SYMBOLS_PER_FILE) this.symbols.push(record);
    this.namespaces.add(namespaceName);
    const bases = readBaseTypes(this.tokens, nameEnd + 1, bodyOpen, this.location.bind(this));
    const draft: TypeDraft = { record, bodyOpen: this.tokens[bodyOpen]?.value === '{' ? bodyOpen : -1, bodyClose, namespaceName, typeName, declarationKind: keyword === 'record' ? 'record' : keyword as TypeDraft['declarationKind'], bases };
    this.typeDrafts.push(draft);
    const nextIndex = bodyClose + 1;
    return { record, bodyOpen: draft.bodyOpen, bodyClose, nextIndex, typeName: qualifiedName };
  }

  private parseMember(
    index: number,
    end: number,
    namespaceName: string,
    containerId: string,
    containerTypeName: string,
    modifiers: readonly string[],
    attributes: readonly string[],
    declarationStart: number
  ): { nextIndex: number } | undefined {
    const first = this.tokens[index];
    if (!first || first.value === '}') return undefined;
    const openingParen = findTopLevelToken(this.tokens, index, end, '(');
    const openingBrace = findTopLevelToken(this.tokens, index, end, '{');
    const semicolon = findTopLevelToken(this.tokens, index, end, ';');
    const expressionBody = findTopLevelToken(this.tokens, index, end, '=>');
    const assignmentBeforeParen = openingParen >= 0 && findTopLevelToken(this.tokens, index, openingParen, '=') >= 0;
    const memberParen = openingParen >= 0 && !assignmentBeforeParen && (openingBrace < 0 || openingParen < openingBrace) && (semicolon < 0 || openingParen < semicolon);
    if (memberParen) {
      const closeParen = this.pairs.get(openingParen);
      if (closeParen === undefined) return undefined;
      const nameInfo = methodNameBefore(this.tokens, index, openingParen);
      if (!nameInfo) return undefined;
      const isConstructor = nameInfo.name === containerTypeName.split('.').at(-1)?.split('<')[0];
      const bodyOpen = closeParen + 1 < end && this.tokens[closeParen + 1]?.value === '{' ? closeParen + 1 : undefined;
      const bodyClose = bodyOpen === undefined ? undefined : this.pairs.get(bodyOpen);
      let memberEnd = bodyClose ?? closeParen;
      if (bodyOpen === undefined) {
        memberEnd = findTopLevelToken(this.tokens, closeParen + 1, end, ';');
        if (memberEnd < 0) memberEnd = closeParen;
      }
      const kind: PendingMember['kind'] = isConstructor ? 'constructor' : 'method';
      const expressionArrow = findTopLevelToken(this.tokens, closeParen + 1, memberEnd + 1, '=>');
      const signatureEnd = bodyOpen ?? (expressionArrow >= 0 ? expressionArrow : memberEnd + 1);
      const signature = tokenText(this.tokens, index, signatureEnd).trim();
      const parameters = this.tokens.slice(openingParen + 1, closeParen);
      const isExtensionMethod = !isConstructor && modifiers.includes('static') && parameters.some((token) => token.value === 'this');
      const pending: PendingMember = {
        name: nameInfo.name,
        kind,
        startToken: declarationStart,
        endToken: memberEnd,
        nameToken: nameInfo.nameIndex,
        ...(bodyOpen !== undefined ? { bodyOpen } : {}),
        ...(bodyClose !== undefined ? { bodyClose } : {}),
        signature,
        accessModifier: this.memberAccess(modifiers, containerId),
        isAsync: modifiers.includes('async'),
        isExtensionMethod,
        isPartial: modifiers.includes('partial'),
        decorators: attributes,
        documentationSummary: this.documentationBefore(this.tokens[declarationStart]?.start ?? first.start),
        containerId,
        containerName: containerTypeName,
        namespaceName
      };
      this.memberDrafts.push(pending);
      this.declarationParenTokens.add(openingParen);
      const id = this.addMemberSymbol(pending);
      if (bodyOpen !== undefined && bodyClose !== undefined) this.memberDrafts[this.memberDrafts.length - 1] = { ...pending, containerId: id };
      return { nextIndex: memberEnd + 1 };
    }

    if (openingBrace >= 0 && (semicolon < 0 || openingBrace < semicolon)) {
      const nameIndex = previousIdentifier(this.tokens, openingBrace - 1, index);
      if (nameIndex >= index) {
        const name = this.tokens[nameIndex]!.value;
        const closeBrace = this.pairs.get(openingBrace);
        if (closeBrace !== undefined && isAccessorBlock(this.tokens, openingBrace, closeBrace)) {
          const pending: PendingMember = {
            name, kind: 'property', startToken: declarationStart, endToken: closeBrace, nameToken: nameIndex,
            signature: tokenText(this.tokens, index, openingBrace).trim(), accessModifier: this.memberAccess(modifiers, containerId),
            isAsync: false, isExtensionMethod: false, isPartial: modifiers.includes('partial'), decorators: attributes,
            documentationSummary: this.documentationBefore(this.tokens[declarationStart]?.start ?? first.start),
            containerId, containerName: containerTypeName, namespaceName
          };
          this.addMemberSymbol(pending);
          return { nextIndex: closeBrace + 1 };
        }
      }
    }

    const endToken = [semicolon, expressionBody].filter((candidate) => candidate >= 0).sort((a, b) => a - b)[0];
    if (endToken === undefined) return undefined;
    if (expressionBody >= 0 && expressionBody < endToken) {
      const nameIndex = previousIdentifier(this.tokens, expressionBody - 1, index);
      if (nameIndex >= index) {
        const pending: PendingMember = {
          name: this.tokens[nameIndex]!.value, kind: 'property', startToken: declarationStart, endToken,
          nameToken: nameIndex, signature: tokenText(this.tokens, index, endToken + 1).trim(), accessModifier: this.memberAccess(modifiers, containerId),
          isAsync: false, isExtensionMethod: false, isPartial: modifiers.includes('partial'), decorators: attributes,
          documentationSummary: this.documentationBefore(this.tokens[declarationStart]?.start ?? first.start),
          containerId, containerName: containerTypeName, namespaceName
        };
        this.addMemberSymbol(pending);
        return { nextIndex: endToken + 1 };
      }
    }
    const fieldNames = splitTopLevel(this.tokens, index, endToken, ',').map((range) => fieldNameInRange(this.tokens, range[0], range[1]));
    const validNames = fieldNames.filter((item): item is { name: string; tokenIndex: number } => item !== undefined);
    if (validNames.length > 0) {
      for (const field of validNames) this.addMemberSymbol({
        name: field.name, kind: 'field', startToken: declarationStart, endToken, nameToken: field.tokenIndex,
        signature: tokenText(this.tokens, index, endToken + 1).trim(), accessModifier: this.memberAccess(modifiers, containerId),
        isAsync: false, isExtensionMethod: false, isPartial: false, decorators: attributes,
        documentationSummary: this.documentationBefore(this.tokens[declarationStart]?.start ?? first.start),
        containerId, containerName: containerTypeName, namespaceName
      });
      return { nextIndex: endToken + 1 };
    }
    return { nextIndex: endToken + 1 };
  }

  private addMemberSymbol(member: PendingMember): string {
    const qualifiedName = `${member.containerName}.${member.name}`;
    const kind: SymbolKind = member.kind === 'constructor' ? 'constructor' : member.kind;
    const start = this.tokens[member.startToken]?.start ?? this.tokens[member.nameToken]!.start;
    const end = this.tokens[member.endToken]?.end ?? this.tokens[member.nameToken]!.end;
    const signature = member.signature || `${member.name}`;
    const id = createStableSymbolId(this.filePath, kind, qualifiedName, signature);
    const accessModifier = member.accessModifier;
    const record = this.makeSymbol({
      id, name: member.name, qualifiedName, kind, location: this.location(start, end), containerId: member.containerId,
      signature, accessModifier, exported: accessModifier === 'public', decorators: member.decorators,
      documentationSummary: member.documentationSummary, isAsync: member.isAsync,
      isExtensionMethod: member.isExtensionMethod, isPartial: member.isPartial
    });
    if (this.symbols.length < MAX_SYMBOLS_PER_FILE) this.symbols.push(record);
    for (let index = member.startToken; index < member.nameToken; index += 1) {
      const candidate = this.tokens[index];
      if (!candidate || candidate.kind !== 'identifier' || NON_TYPE_NAMES.has(candidate.value) || !/^\p{Lu}/u.test(candidate.value)) continue;
      this.pendingTypeReferences.push({ fromSymbolId: id, name: candidate.value, location: this.location(candidate.start, candidate.end) });
    }
    return id;
  }

  private memberAccess(modifiers: readonly string[], containerId: string): AccessModifier {
    if (modifiers.length > 0) return accessOf(modifiers, false);
    const container = this.symbols.find((symbol) => symbol.id === containerId);
    return container?.kind === 'interface' ? 'public' : 'private';
  }

  private resolveTypeRelationships(): void {
    const symbolsByName = new Map<string, SymbolRecord[]>();
    for (const symbol of this.symbols) {
      const shortName = symbol.name.replace(/<.*$/, '');
      const values = symbolsByName.get(shortName) ?? [];
      values.push(symbol);
      symbolsByName.set(shortName, values);
    }
    for (const type of this.typeDrafts) {
      type.bases.forEach((base, baseIndex) => {
        const target = symbolsByName.get(base.name.split('.').at(-1) ?? base.name)?.find((symbol) => ['class', 'record', 'struct', 'interface'].includes(symbol.kind));
        const kind: SymbolRelationship['kind'] = type.declarationKind === 'interface' || target?.kind === 'interface' || baseIndex > 0 ? 'implements' : 'extends';
        this.references.push(makeCSharpReference(this.filePath, base.name, base.location, 'type', target?.id));
        this.relationships.push({ kind, fromSymbolId: type.record.id, ...(target ? { toSymbolId: target.id } : {}), targetName: base.name, location: base.location });
      });
    }
    for (const reference of this.pendingTypeReferences) {
      const target = symbolsByName.get(reference.name.split('.').at(-1) ?? reference.name)?.find((symbol) => ['class', 'record', 'struct', 'interface', 'enum'].includes(symbol.kind));
      this.references.push(makeCSharpReference(this.filePath, reference.name, reference.location, 'type', target?.id));
      this.relationships.push({ kind: 'type-reference', fromSymbolId: reference.fromSymbolId, ...(target ? { toSymbolId: target.id } : {}), targetName: reference.name, location: reference.location });
    }
  }

  private readonly callEdges: CallEdge[] = [];

  private extractCallsAndBodyTypes(): void {
    const names = new Map<string, SymbolRecord[]>();
    for (const symbol of this.symbols) {
      const candidates = names.get(symbol.name) ?? [];
      candidates.push(symbol);
      names.set(symbol.name, candidates);
    }
    const members = this.memberDrafts.filter((member) => member.kind === 'method' || member.kind === 'constructor');
    for (let index = 0; index < this.tokens.length; index += 1) {
      if ((index & 255) === 0) this.checkCancellation();
      const token = this.tokens[index];
      if (!token || token.kind !== 'identifier') continue;
      if (['new', 'is', 'as', 'typeof', 'default'].includes(token.value)) {
        const targetToken = this.tokens[index + 1];
        if (targetToken?.kind === 'identifier' && !NON_TYPE_NAMES.has(targetToken.value)) {
          this.addTypeReference(targetToken.value, targetToken.start, targetToken.end, members);
        }
      }
      if (this.tokens[index + 1]?.value !== '(' || BUILTIN_CALLEES.has(token.value) || this.declarationParenTokens.has(index + 1)) continue;
      const caller = smallestOwner(members, index, this.tokens);
      if (!caller) continue;
      const callerSymbol = this.symbols.find((symbol) => symbol.id === caller.containerId);
      const calleeCandidates = names.get(token.value) ?? [];
      const callee = calleeCandidates.find((symbol) => symbol.kind === 'method' || symbol.kind === 'constructor');
      const startToken = qualifiedCalleeStart(this.tokens, index);
      const calleeName = tokenText(this.tokens, startToken, index + 1).replace(/\s+/g, '');
      const location = this.location(this.tokens[startToken]!.start, this.tokens[index + 1]!.end);
      if (!callerSymbol) continue;
      this.callEdges.push({ callerSymbolId: callerSymbol.id, ...(callee ? { calleeSymbolId: callee.id } : {}), calleeName, location, isResolved: callee !== undefined });
      this.references.push(makeCSharpReference(this.filePath, calleeName, location, 'call', callee?.id));
      this.relationships.push({ kind: 'calls', fromSymbolId: callerSymbol.id, ...(callee ? { toSymbolId: callee.id } : {}), targetName: calleeName, location });
    }
  }

  private addTypeReference(name: string, start: number, end: number, members: readonly PendingMember[]): void {
    const target = this.symbols.find((symbol) => symbol.name.replace(/<.*$/, '') === name.split('.').at(-1) && ['class', 'record', 'struct', 'interface', 'enum', 'record'].includes(symbol.kind));
    const owner = smallestOwner(members, this.tokenIndexAt(start), this.tokens);
    const location = this.location(start, end);
    this.references.push(makeCSharpReference(this.filePath, name, location, 'type', target?.id));
    this.relationships.push({ kind: 'type-reference', ...(owner ? { fromSymbolId: owner.containerId } : {}), ...(target ? { toSymbolId: target.id } : {}), targetName: name, location });
  }

  private readAttributes(index: number, end: number): { values: readonly string[]; nextIndex: number } {
    const values: string[] = [];
    let cursor = index;
    while (this.tokens[cursor]?.value === '[') {
      const close = this.pairs.get(cursor);
      if (close === undefined || close >= end) break;
      for (const [partStart, partEnd] of splitTopLevel(this.tokens, cursor + 1, close, ',')) {
        const openParen = this.tokens.findIndex((token, tokenIndex) => tokenIndex >= partStart && tokenIndex < partEnd && token.value === '(');
        const nameEnd = openParen >= 0 ? openParen : partEnd;
        const name = tokenText(this.tokens, partStart, nameEnd).replace(/\s+/g, '');
        if (name && !name.endsWith(':')) values.push(name);
      }
      cursor = close + 1;
    }
    return { values, nextIndex: cursor };
  }

  private readModifiers(index: number, end: number): { values: readonly string[]; nextIndex: number } {
    const values: string[] = [];
    let cursor = index;
    while (cursor < end && MODIFIERS.has(this.tokens[cursor]?.value ?? '')) {
      values.push(this.tokens[cursor]!.value);
      cursor += 1;
    }
    return { values, nextIndex: cursor };
  }

  private skipStatement(index: number, end: number): number {
    let cursor = index;
    while (cursor < end) {
      if (this.tokens[cursor]?.value === ';') return cursor + 1;
      const close = this.pairs.get(cursor);
      if (close !== undefined && close > cursor) cursor = close;
      cursor += 1;
    }
    return Math.max(index + 1, end);
  }

  private makeSymbol(input: {
    readonly id: string; readonly name: string; readonly qualifiedName: string; readonly kind: SymbolKind;
    readonly location: SourceLocation; readonly containerId?: string; readonly signature?: string;
    readonly accessModifier?: AccessModifier; readonly exported: boolean; readonly decorators: readonly string[];
    readonly documentationSummary?: string; readonly isAsync?: boolean; readonly isExtensionMethod?: boolean; readonly isPartial?: boolean;
  }): SymbolRecord {
    return {
      id: input.id, filePath: this.filePath, name: input.name, qualifiedName: input.qualifiedName, kind: input.kind,
      languageId: 'csharp', location: input.location,
      ...(input.containerId ? { containerId: input.containerId } : {}),
      ...(input.signature ? { signature: redactSecrets(input.signature) } : {}),
      exported: input.exported,
      ...(input.accessModifier ? { accessModifier: input.accessModifier } : {}),
      decorators: input.decorators.map(redactSecrets), dependencies: [], testRelationships: [],
      ...(input.documentationSummary ? { documentationSummary: redactSecrets(input.documentationSummary) } : {}),
      ...(input.isAsync ? { isAsync: true } : {}),
      ...(input.isExtensionMethod ? { isExtensionMethod: true } : {}),
      ...(input.isPartial ? { isPartial: true } : {})
    };
  }

  private documentationBefore(offset: number): string | undefined {
    let prior: CSharpToken | undefined;
    for (const token of this.tokens) {
      if (token.start >= offset) break;
      if (token.kind === 'documentation') prior = token;
    }
    if (!prior || this.sourceText.slice(prior.end, offset).trim().length > 0) return undefined;
    const summary = prior.value.replace(/^\/\*+|\*\/$|^\/\/\/+|^\s*\* ?/gm, '').trim().split(/\n\s*\n/)[0]?.trim();
    return summary || undefined;
  }

  private location(start: number, end: number): SourceLocation {
    const startLineIndex = lineForOffset(this.lineStarts, start);
    const endLineIndex = lineForOffset(this.lineStarts, end);
    return {
      path: this.filePath,
      startLine: startLineIndex + 1,
      startColumn: start - (this.lineStarts[startLineIndex] ?? 0) + 1,
      endLine: endLineIndex + 1,
      endColumn: end - (this.lineStarts[endLineIndex] ?? 0) + 1
    };
  }

  private tokenIndexAt(offset: number): number {
    return this.tokens.findIndex((token) => token.start >= offset);
  }

  private checkCancellation(): void {
    this.nodeChecks += 1;
    if ((this.nodeChecks & 127) === 0 && this.cancellationToken) throwIfCancellationRequested(this.cancellationToken);
  }
}

function tokenize(sourceText: string, filePath: string, token?: vscode.CancellationToken): { tokens: CSharpToken[]; diagnostics: AnalysisDiagnostic[] } {
  const tokens: CSharpToken[] = [];
  const diagnostics: AnalysisDiagnostic[] = [];
  let index = 0;
  while (index < sourceText.length) {
    if ((index & 2_047) === 0 && token) throwIfCancellationRequested(token);
    const character = sourceText[index]!;
    if (/\s/.test(character)) { index += 1; continue; }
    if (character === '/' && sourceText[index + 1] === '/') {
      const start = index;
      const documentation = sourceText[index + 2] === '/';
      index += 2;
      while (index < sourceText.length && sourceText[index] !== '\n') index += 1;
      if (documentation) tokens.push({ value: sourceText.slice(start, index), kind: 'documentation', start, end: index });
      continue;
    }
    if (character === '/' && sourceText[index + 1] === '*') {
      const start = index;
      const documentation = sourceText[index + 2] === '*';
      index += 2;
      while (index < sourceText.length && !(sourceText[index] === '*' && sourceText[index + 1] === '/')) index += 1;
      if (index >= sourceText.length) {
        diagnostics.push(diagnosticAt(9001, 'Unterminated block comment.', filePath, sourceText, start, sourceText.length));
        if (documentation) tokens.push({ value: sourceText.slice(start), kind: 'documentation', start, end: sourceText.length });
        break;
      }
      index += 2;
      if (documentation) tokens.push({ value: sourceText.slice(start, index), kind: 'documentation', start, end: index });
      continue;
    }
    const stringStart = readStringStart(sourceText, index);
    if (stringStart) {
      const end = findStringEnd(sourceText, stringStart.quoteOffset, stringStart.rawQuotes, stringStart.verbatim);
      if (end === undefined) {
        diagnostics.push(diagnosticAt(9002, 'Unterminated string or character literal.', filePath, sourceText, index, sourceText.length));
        tokens.push({ value: sourceText.slice(index), kind: 'string', start: index, end: sourceText.length });
        break;
      }
      tokens.push({ value: sourceText.slice(index, end), kind: 'string', start: index, end });
      index = end;
      continue;
    }
    if (isIdentifierStart(character)) {
      const start = index++;
      while (index < sourceText.length && isIdentifierPart(sourceText[index]!)) index += 1;
      tokens.push({ value: sourceText.slice(start, index), kind: 'identifier', start, end: index });
      continue;
    }
    if (/[0-9]/.test(character)) {
      const start = index++;
      while (index < sourceText.length && /[\w.]/.test(sourceText[index]!)) index += 1;
      tokens.push({ value: sourceText.slice(start, index), kind: 'number', start, end: index });
      continue;
    }
    const operator = ['=>', '::', '?.', '??', '&&', '||', '==', '!=', '<=', '>=', '++', '--', '+=', '-=', '??=', '...', '<<', '>>']
      .find((candidate) => sourceText.startsWith(candidate, index));
    const value = operator ?? character;
    tokens.push({ value, kind: 'punctuation', start: index, end: index + value.length });
    index += value.length;
  }
  return { tokens, diagnostics };
}

function pairDelimiters(tokens: readonly CSharpToken[], sourceText: string, filePath: string): { pairs: Map<number, number>; diagnostics: AnalysisDiagnostic[] } {
  const pairs = new Map<number, number>();
  const diagnostics: AnalysisDiagnostic[] = [];
  const stack: Array<{ index: number; value: string }> = [];
  const openFor: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index]!.value;
    if (['(', '[', '{'].includes(value)) stack.push({ index, value });
    else if (value in openFor) {
      const open = stack.pop();
      if (!open || open.value !== openFor[value]) diagnostics.push(diagnosticAt(9003, `Unmatched '${value}' delimiter.`, filePath, sourceText, tokens[index]!.start, tokens[index]!.end));
      else { pairs.set(open.index, index); pairs.set(index, open.index); }
    }
  }
  for (const open of stack) diagnostics.push(diagnosticAt(9004, `Unclosed '${open.value}' delimiter.`, filePath, sourceText, tokens[open.index]!.start, tokens[open.index]!.end));
  return { pairs, diagnostics };
}

function isTypeKeyword(value: string | undefined): value is 'class' | 'record' | 'struct' | 'interface' | 'enum' {
  return value === 'class' || value === 'record' || value === 'struct' || value === 'interface' || value === 'enum';
}

function readBaseTypes(
  tokens: readonly CSharpToken[],
  start: number,
  end: number,
  locate: (start: number, end: number) => SourceLocation
): TypeDraft['bases'] {
  let colon = -1;
  const where = findTopLevelToken(tokens, start, end, 'where');
  const headerEnd = where >= 0 ? where : end;
  for (let index = start; index < headerEnd; index += 1) if (tokens[index]?.value === ':') { colon = index; break; }
  if (colon < 0) return [];
  const baseEnd = headerEnd;
  return splitTopLevel(tokens, colon + 1, baseEnd, ',').flatMap(([startIndex, endIndex], index) => {
    const name = tokenText(tokens, startIndex, endIndex).replace(/\s+/g, '').replace(/<.*$/, '');
    return name ? [{ name, index, location: locate(tokens[startIndex]!.start, tokens[endIndex - 1]!.end) }] : [];
  });
}

function methodNameBefore(tokens: readonly CSharpToken[], start: number, openParen: number): { name: string; nameIndex: number } | undefined {
  let nameIndex = openParen - 1;
  if (tokens[nameIndex]?.value === '>') {
    const genericOpen = findAngleOpen(tokens, nameIndex, start);
    if (genericOpen !== undefined) nameIndex = genericOpen - 1;
  }
  const nameToken = tokens[nameIndex];
  if (!nameToken || nameToken.kind !== 'identifier') return undefined;
  return { name: nameToken.value, nameIndex };
}

function findTopLevelToken(tokens: readonly CSharpToken[], start: number, end: number, value: string): number {
  let index = start;
  while (index < end) {
    if (tokens[index]?.value === value) return index;
    const close = tokens[index]?.value === '(' || tokens[index]?.value === '[' || tokens[index]?.value === '{' ? findMatchingLocal(tokens, index, end) : undefined;
    if (close !== undefined) index = close;
    index += 1;
  }
  return -1;
}

function splitTopLevel(tokens: readonly CSharpToken[], start: number, end: number, delimiter: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let rangeStart = start;
  let index = start;
  let angle = 0;
  while (index < end) {
    const value = tokens[index]?.value;
    if (value === '<') angle += 1;
    else if (value === '>' && angle > 0) angle -= 1;
    if (angle === 0 && value === delimiter) {
      if (rangeStart < index) ranges.push([rangeStart, index]);
      rangeStart = index + 1;
    }
    const close = ['(', '[', '{'].includes(value ?? '') ? findMatchingLocal(tokens, index, end) : undefined;
    if (close !== undefined) index = close;
    index += 1;
  }
  if (rangeStart < end) ranges.push([rangeStart, end]);
  return ranges;
}

function fieldNameInRange(tokens: readonly CSharpToken[], start: number, end: number): { name: string; tokenIndex: number } | undefined {
  const equals = findTopLevelToken(tokens, start, end, '=');
  const stop = equals >= 0 ? equals : end;
  let candidate = -1;
  for (let index = start; index < stop; index += 1) if (tokens[index]?.kind === 'identifier' && !MODIFIERS.has(tokens[index]!.value)) candidate = index;
  if (candidate < 0) return undefined;
  return { name: tokens[candidate]!.value, tokenIndex: candidate };
}

function isAccessorBlock(tokens: readonly CSharpToken[], open: number, close: number): boolean {
  const accessorNames = new Set(['get', 'set', 'init', 'add', 'remove']);
  return tokens.slice(open + 1, close).some((token) => accessorNames.has(token.value));
}

function findMatchingLocal(tokens: readonly CSharpToken[], open: number, end: number): number | undefined {
  const value = tokens[open]?.value;
  const close = value === '(' ? ')' : value === '[' ? ']' : value === '{' ? '}' : undefined;
  if (!close) return undefined;
  let depth = 0;
  for (let index = open; index < end; index += 1) {
    if (tokens[index]?.value === value) depth += 1;
    else if (tokens[index]?.value === close && --depth === 0) return index;
  }
  return undefined;
}

function findAngleClose(tokens: readonly CSharpToken[], open: number, end: number): number | undefined {
  let depth = 0;
  for (let index = open; index < end; index += 1) {
    if (tokens[index]?.value === '<') depth += 1;
    else if (tokens[index]?.value === '>' && --depth === 0) return index;
  }
  return undefined;
}

function findAngleOpen(tokens: readonly CSharpToken[], close: number, start: number): number | undefined {
  let depth = 0;
  for (let index = close; index >= start; index -= 1) {
    if (tokens[index]?.value === '>') depth += 1;
    else if (tokens[index]?.value === '<' && --depth === 0) return index;
  }
  return undefined;
}

function previousIdentifier(tokens: readonly CSharpToken[], index: number, minimum: number): number {
  for (let current = index; current >= minimum; current -= 1) if (tokens[current]?.kind === 'identifier') return current;
  return -1;
}

function qualifiedCalleeStart(tokens: readonly CSharpToken[], nameIndex: number): number {
  let start = nameIndex;
  while (start >= 2 && tokens[start - 1]?.value === '.' && tokens[start - 2]?.kind === 'identifier') start -= 2;
  return start;
}

function smallestOwner(members: readonly PendingMember[], tokenIndex: number, tokens: readonly CSharpToken[]): PendingMember | undefined {
  const offset = tokens[tokenIndex]?.start ?? -1;
  let selected: PendingMember | undefined;
  let smallest = Number.POSITIVE_INFINITY;
  for (const member of members) {
    if (member.bodyOpen === undefined || member.bodyClose === undefined) continue;
    const start = tokens[member.bodyOpen]?.start ?? -1;
    const end = tokens[member.bodyClose]?.end ?? -1;
    if (start <= offset && offset <= end && end - start < smallest) { selected = member; smallest = end - start; }
  }
  return selected;
}

function mergePartialSymbols(symbols: readonly SymbolRecord[]): readonly SymbolRecord[] {
  const merged = new Map<string, SymbolRecord>();
  for (const symbol of symbols) {
    const previous = merged.get(symbol.id);
    if (!previous) { merged.set(symbol.id, symbol); continue; }
    merged.set(symbol.id, {
      ...previous,
      location: {
        ...previous.location,
        startLine: Math.min(previous.location.startLine, symbol.location.startLine),
        endLine: Math.max(previous.location.endLine, symbol.location.endLine),
        startColumn: previous.location.startLine <= symbol.location.startLine ? previous.location.startColumn : symbol.location.startColumn,
        endColumn: previous.location.endLine >= symbol.location.endLine ? previous.location.endColumn : symbol.location.endColumn
      },
      documentationSummary: previous.documentationSummary ?? symbol.documentationSummary,
      decorators: [...new Set([...previous.decorators, ...symbol.decorators])]
    });
  }
  return [...merged.values()].sort((left, right) => left.location.startLine - right.location.startLine || left.qualifiedName.localeCompare(right.qualifiedName));
}

function attachSymbolDependencies(symbols: readonly SymbolRecord[], relationships: readonly SymbolRelationship[]): readonly SymbolRecord[] {
  return symbols.map((symbol) => ({
    ...symbol,
    dependencies: [...new Set([
      ...symbol.dependencies,
      ...relationships.filter((relationship) => relationship.fromSymbolId === symbol.id)
        .map((relationship) => relationship.toSymbolId ?? relationship.targetPath ?? relationship.targetName)
    ])].sort()
  }));
}

function resolveNamespaceEdges(
  imports: readonly ImportRecord[],
  sourcePath: string,
  workspaceRoot: string,
  resolver?: ImportResolver
): readonly DependencyEdge[] {
  const edges = new Map<string, DependencyEdge>();
  for (const imported of imports) {
    const known = resolver?.resolveNamespace(imported.specifier) ?? [];
    const matching = known.map((absolute) => toWorkspaceRelativePath(absolute, workspaceRoot)).filter((item): item is string => item !== undefined && item !== sourcePath);
    const targets = matching.length > 0 ? matching : [`namespace:${imported.specifier}`];
    for (const toPath of targets) edges.set(`${sourcePath}\0${toPath}`, {
      fromPath: sourcePath, toPath, kind: 'namespace', symbolNames: imported.importedNames
    });
  }
  return [...edges.values()].sort((left, right) => left.toPath.localeCompare(right.toPath));
}

function uniqueRelationships(relationships: readonly SymbolRelationship[]): readonly SymbolRelationship[] {
  const unique = new Map<string, SymbolRelationship>();
  for (const relationship of relationships) {
    const key = `${relationship.kind}\0${relationship.fromSymbolId ?? ''}\0${relationship.toSymbolId ?? ''}\0${relationship.targetName}\0${relationship.location.startLine}:${relationship.location.startColumn}`;
    unique.set(key, relationship);
  }
  return [...unique.values()].sort((left, right) => left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn);
}

function uniqueReferences(references: readonly ReferenceRecord[]): readonly ReferenceRecord[] {
  const byId = new Map(references.map((reference) => [reference.id, reference]));
  return [...byId.values()].sort((left, right) => left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn);
}

function makeCSharpReference(filePath: string, targetName: string, location: SourceLocation, kind: ReferenceRecord['kind'], resolvedSymbolId?: string): ReferenceRecord {
  return { id: hashContent(`${filePath}\0${kind}\0${targetName}\0${location.startLine}:${location.startColumn}`), targetName, sourcePath: filePath, location, kind, ...(resolvedSymbolId ? { resolvedSymbolId } : {}) };
}

function accessOf(modifiers: readonly string[], topLevel: boolean): AccessModifier {
  if (modifiers.includes('protected') && modifiers.includes('internal')) return 'protected internal';
  if (modifiers.includes('private') && modifiers.includes('protected')) return 'private protected';
  if (modifiers.includes('public')) return 'public';
  if (modifiers.includes('internal')) return 'internal';
  if (modifiers.includes('protected')) return 'protected';
  if (modifiers.includes('private')) return 'private';
  return topLevel ? 'internal' : 'private';
}

function tokenText(tokens: readonly CSharpToken[], start: number, end: number): string {
  return tokens.slice(start, end).map((token) => token.value).join(' ');
}

function joinQualified(namespaceName: string, containerName: string | undefined, name: string): string {
  return [namespaceName, containerName, name].filter(Boolean).join('.');
}

function compareByLocation(left: { readonly location: SourceLocation }, right: { readonly location: SourceLocation }): number {
  return left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn;
}

function lineForOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((lineStarts[middle] ?? 0) <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

function diagnosticAt(code: number, message: string, filePath: string, sourceText: string, start: number, end: number): AnalysisDiagnostic {
  const lines = [0];
  for (let index = 0; index < sourceText.length; index += 1) if (sourceText[index] === '\n') lines.push(index + 1);
  const startLineIndex = lineForOffset(lines, start);
  const endLineIndex = lineForOffset(lines, end);
  return {
    code,
    message,
    severity: 'error',
    location: {
      path: filePath,
      startLine: startLineIndex + 1,
      startColumn: start - (lines[startLineIndex] ?? 0) + 1,
      endLine: endLineIndex + 1,
      endColumn: end - (lines[endLineIndex] ?? 0) + 1
    }
  };
}

function readStringStart(source: string, index: number): { quoteOffset: number; rawQuotes: number; verbatim: boolean } | undefined {
  let cursor = index;
  while (cursor < source.length && cursor - index < 3 && ['$','@'].includes(source[cursor] ?? '')) cursor += 1;
  if (source[cursor] === '\'' || source[cursor] === '"') {
    const quote = source[cursor]!;
    let rawQuotes = 1;
    if (quote === '"') while (source[cursor + rawQuotes] === '"') rawQuotes += 1;
    return { quoteOffset: cursor, rawQuotes, verbatim: source.slice(index, cursor).includes('@') };
  }
  return undefined;
}

function findStringEnd(source: string, quoteOffset: number, rawQuotes: number, verbatim: boolean): number | undefined {
  const quote = source[quoteOffset]!;
  let index = quoteOffset + rawQuotes;
  while (index < source.length) {
    if (quote === '"' && rawQuotes > 1 && source.slice(index, index + rawQuotes) === '"'.repeat(rawQuotes)) return index + rawQuotes;
    if (rawQuotes === 1 && source[index] === quote) {
      if (verbatim && quote === '"' && source[index + 1] === '"') { index += 2; continue; }
      if (!verbatim && source[index - 1] === '\\') { index += 1; continue; }
      return index + 1;
    }
    if (quote === '\'' && source[index] === '\n') return undefined;
    index += 1;
  }
  return undefined;
}

function isIdentifierStart(character: string): boolean {
  return /[\p{L}_@]/u.test(character);
}

function isIdentifierPart(character: string): boolean {
  return /[\p{L}\p{N}_@]/u.test(character);
}

async function fileStat(filePath: string): Promise<{ readonly mtime: Date } | undefined> {
  try { const stat = await fs.stat(filePath); return { mtime: stat.mtime }; }
  catch { return undefined; }
}
