import ts from 'typescript';
import type {
  AnalysisDiagnostic, CallEdge, ExportRecord, ImportBinding, ImportRecord,
  ReferenceRecord, SourceLocation, SymbolKind, SymbolRecord, SymbolRelationship
} from '../types';
import { hashContent } from '../utils/hash';
import { normalizePath } from '../utils/paths';
import { throwIfCancellationRequested, type CancellationTokenLike } from '../utils/cancellation';
import { redactSecrets } from '../utils/redaction';
import { MAX_SYMBOLS_PER_FILE } from '../constants';

interface SymbolDraft {
  readonly node: ts.Node;
  readonly record: SymbolRecord;
}

export interface SymbolExtractionResult {
  readonly symbols: readonly SymbolRecord[];
  readonly references: readonly ReferenceRecord[];
  readonly imports: readonly ImportRecord[];
  readonly exports: readonly ExportRecord[];
  readonly callEdges: readonly CallEdge[];
  readonly relationships: readonly SymbolRelationship[];
}

/** Extracts stable symbol, import, export, reference, and call metadata from a parsed TS/JS file. */
export function extractSymbols(
  sourceFile: ts.SourceFile,
  filePath: string,
  cancellationToken?: CancellationTokenLike
): SymbolExtractionResult {
  const normalizedPath = normalizePath(filePath);
  const imports = extractImports(sourceFile, normalizedPath);
  const exports = extractExports(sourceFile, normalizedPath);
  const exportedLocals = new Set(exports.flatMap((record) => record.localName ? [record.localName] : []));
  const drafts: SymbolDraft[] = [];
  const duplicateIds = new Map<string, number>();
  let visitedNodes = 0;
  const stack: { node: ts.Node; scope: readonly string[]; containerId?: string; parentIsExported: boolean; parentKind?: SymbolKind }[] = [
    { node: sourceFile, scope: [], parentIsExported: false }
  ];
  while (stack.length) {
    const frame = stack.pop()!;
    const { node, scope, containerId, parentIsExported, parentKind } = frame;
    visitedNodes += 1;
    if (visitedNodes > 500_000) throw new Error('TypeScript syntax tree exceeds the analysis node limit.');
    if ((visitedNodes & 127) === 0 && cancellationToken) throwIfCancellationRequested(cancellationToken);
    const info = describeSymbol(node, sourceFile);
    let childScope = scope;
    let childContainerId = containerId;
    let childIsExported = parentIsExported;
    let childKind = parentKind;
    if (info && drafts.length < MAX_SYMBOLS_PER_FILE) {
      const qualifiedName = [...scope, info.name].join('.');
      const signature = redactSecrets(getSignature(node, info, sourceFile) ?? '');
      const baseId = createStableSymbolId(normalizedPath, info.kind, qualifiedName, signature ?? '');
      const duplicateNumber = duplicateIds.get(baseId) ?? 0;
      duplicateIds.set(baseId, duplicateNumber + 1);
      const id = duplicateNumber === 0 ? baseId : `${baseId}:${duplicateNumber}`;
      const location = locationOf(sourceFile, node, normalizedPath);
      const record: SymbolRecord = {
        id,
        filePath: normalizedPath,
        name: info.name,
        qualifiedName,
        kind: info.kind,
        languageId: sourceFile.languageVariant === ts.LanguageVariant.JSX
          ? (sourceFile.fileName.endsWith('.tsx') ? 'typescriptreact' : 'javascriptreact')
          : (sourceFile.fileName.endsWith('.js') || sourceFile.fileName.endsWith('.mjs') || sourceFile.fileName.endsWith('.cjs') ? 'javascript' : 'typescript'),
        location,
        ...(containerId ? { containerId } : {}),
        ...(signature ? { signature } : {}),
        exported: isDeclarationExported(node) || exportedLocals.has(info.name)
          || (parentIsExported && (parentKind === 'class' || parentKind === 'interface' || parentKind === 'enum') && isPublicMember(node)),
        ...(documentationSummary(node) ? { documentationSummary: redactSecrets(documentationSummary(node)!) } : {}),
        decorators: getDecoratorTexts(node, sourceFile).map(redactSecrets),
        dependencies: [],
        testRelationships: []
      };
      drafts.push({ node, record });
      if (info.opensScope) {
        childScope = [...scope, info.name];
        childContainerId = id;
        childIsExported = (info.kind === 'class' || info.kind === 'interface') && record.exported;
        childKind = info.kind;
      }
    }
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => { children.push(child); });
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push({ node: children[index]!, scope: childScope, containerId: childContainerId, parentIsExported: childIsExported, parentKind: childKind });
  }
  if (cancellationToken) throwIfCancellationRequested(cancellationToken);
  const symbols = drafts.map(({ record }) => record);
  const references: ReferenceRecord[] = [];
  const calls: CallEdge[] = [];
  const relationships: SymbolRelationship[] = [];
  const symbolsByName = indexSymbolsByName(symbols);
  const symbolByNode = new WeakMap<ts.Node, SymbolRecord>(drafts.map(({ node, record }) => [node, record]));
  for (const imported of imports) references.push(makeReference(normalizedPath, imported.specifier, imported.location, 'import'));
  for (const exported of exports) {
    if (!exported.localName) continue;
    const sourceSymbol = findSymbol(symbolsByName, exported.localName);
    if (!sourceSymbol) continue;
    references.push(makeReference(normalizedPath, exported.localName, exported.location, 'export', sourceSymbol.id));
    relationships.push({ kind: 'exports', fromSymbolId: sourceSymbol.id, targetName: exported.exportedName, location: exported.location });
  }

  visitedNodes = 0;
  const collectRelationships = (node: ts.Node, inheritedOwner?: SymbolRecord): void => {
    visitedNodes += 1;
    if ((visitedNodes & 127) === 0 && cancellationToken) throwIfCancellationRequested(cancellationToken);
    const owner = symbolByNode.get(node) ?? inheritedOwner;
    if (ts.isTypeReferenceNode(node)) {
      const targetName = node.typeName.getText(sourceFile);
      const target = findSymbol(symbolsByName, terminalName(targetName));
      const location = locationOf(sourceFile, node, normalizedPath);
      references.push(makeReference(normalizedPath, targetName, location, 'type', target?.id));
      relationships.push({ kind: 'type-reference', ...(owner ? { fromSymbolId: owner.id } : {}), ...(target ? { toSymbolId: target.id } : {}), targetName, location });
    } else if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent)) {
      const targetName = node.expression.getText(sourceFile);
      const target = findSymbol(symbolsByName, terminalName(targetName));
      const location = locationOf(sourceFile, node, normalizedPath);
      const kind = node.parent.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends';
      references.push(makeReference(normalizedPath, targetName, location, 'type', target?.id));
      relationships.push({ kind, ...(owner ? { fromSymbolId: owner.id } : {}), ...(target ? { toSymbolId: target.id } : {}), targetName, location });
    } else if (ts.isCallExpression(node) && !isModuleLoaderCall(node)) {
      const targetName = expressionName(node.expression, sourceFile);
      if (targetName && owner) {
        const target = findSymbol(symbolsByName, terminalName(targetName));
        const location = locationOf(sourceFile, node, normalizedPath);
        references.push(makeReference(normalizedPath, targetName, location, 'call', target?.id));
        calls.push({
          callerSymbolId: owner.id,
          ...(target ? { calleeSymbolId: target.id } : {}),
          calleeName: targetName,
          location,
          isResolved: target !== undefined
        });
        relationships.push({ kind: 'calls', fromSymbolId: owner.id, ...(target ? { toSymbolId: target.id } : {}), targetName, location });
      }
    } else if (ts.isPropertyAccessExpression(node) && !isCallTarget(node)) {
      const targetName = node.name.text;
      if (owner) {
        const target = findSymbol(symbolsByName, targetName);
        const location = locationOf(sourceFile, node, normalizedPath);
        const kind = isWriteAccess(node) ? 'write' : 'read';
        references.push(makeReference(normalizedPath, node.getText(sourceFile), location, kind, target?.id));
        relationships.push({ kind: 'property-access', fromSymbolId: owner.id, ...(target ? { toSymbolId: target.id } : {}), targetName: node.getText(sourceFile), location });
      }
    }
    ts.forEachChild(node, (child) => collectRelationships(child, owner));
  };
  collectRelationships(sourceFile);

  const dependenciesBySymbol = new Map<string, Set<string>>();
  for (const relationship of relationships) {
    if (!relationship.fromSymbolId) continue;
    const dependency = relationship.toSymbolId ?? relationship.targetPath ?? relationship.targetName;
    const dependencies = dependenciesBySymbol.get(relationship.fromSymbolId) ?? new Set<string>();
    dependencies.add(dependency);
    dependenciesBySymbol.set(relationship.fromSymbolId, dependencies);
  }
  const symbolsWithDependencies = symbols.map((symbol) => ({
    ...symbol,
    dependencies: [...(dependenciesBySymbol.get(symbol.id) ?? [])].sort()
  }));
  return {
    symbols: symbolsWithDependencies,
    references: deduplicateReferences(references),
    imports,
    exports,
    callEdges: calls,
    relationships: deduplicateRelationships(relationships)
  };
}

/** Builds declaration IDs from normalized file, kind, qualified name, and signature. */
export function createStableSymbolId(filePath: string, kind: SymbolKind, qualifiedName: string, identity = ''): string {
  return hashContent(`${normalizePath(filePath)}\0${kind}\0${qualifiedName}\0${identity}`);
}

/** Extracts ES module, CommonJS, dynamic, and TypeScript import-type records. */
export function extractImports(sourceFile: ts.SourceFile, filePath: string): readonly ImportRecord[] {
  const imports: ImportRecord[] = [];
  const addImport = (specifier: string, node: ts.Node, names: readonly string[], isTypeOnly: boolean, form: ImportRecord['form'], bindings: readonly ImportBinding[] = []): void => {
    imports.push({
      sourcePath: filePath,
      specifier,
      importedNames: [...new Set(names)].sort(),
      ...(bindings.length > 0 ? { bindings } : {}),
      isTypeOnly,
      location: locationOf(sourceFile, node, filePath),
      form
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names: string[] = [];
      const bindings: ImportBinding[] = [];
      if (clause?.name) {
        names.push('default');
        bindings.push({ importedName: 'default', localName: clause.name.text });
      }
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        names.push('*');
        bindings.push({ importedName: '*', localName: clause.namedBindings.name.text });
      }
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          names.push(importedName);
          bindings.push({ importedName, localName: element.name.text });
        }
      }
      addImport(node.moduleSpecifier.text, node, names, clause?.isTypeOnly ?? false, 'esmodule', bindings);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      addImport(node.moduleReference.expression.text, node, ['*'], false, 'commonjs', [{ importedName: '*', localName: node.name.text }]);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.exportClause && ts.isNamedExports(node.exportClause)
        ? node.exportClause.elements.map((element) => ({ importedName: element.propertyName?.text ?? element.name.text, localName: element.name.text }))
        : [];
      const names = bindings.length > 0 ? bindings.map((binding) => binding.importedName) : ['*'];
      addImport(node.moduleSpecifier.text, node, names, node.isTypeOnly, 're-export', bindings);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      const specifier = node.arguments[0].text;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) addImport(specifier, node, [], false, 'dynamic');
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const declaration = ts.isVariableDeclaration(node.parent) ? node.parent : undefined;
        const localName = declaration ? bindingName(declaration.name, sourceFile) : undefined;
        addImport(specifier, node, ['*'], false, 'commonjs', localName ? [{ importedName: '*', localName }] : []);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      addImport(node.argument.literal.text, node, [], true, 'dynamic');
    }
  };
  walkNodes(sourceFile, visit);
  return imports.sort((left, right) => left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn);
}

/** Extracts declared exports and the common CommonJS assignment forms. */
export function extractExports(sourceFile: ts.SourceFile, filePath: string): readonly ExportRecord[] {
  const exports: ExportRecord[] = [];
  const add = (exportedName: string, localName: string | undefined, node: ts.Node, isDefault: boolean): void => {
    exports.push({ sourcePath: filePath, exportedName, ...(localName ? { localName } : {}), isDefault, location: locationOf(sourceFile, node, filePath) });
  };
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (!statement.exportClause) add('*', undefined, statement, false);
      else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) add(element.name.text, element.propertyName?.text ?? element.name.text, element, element.name.text === 'default');
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      add(statement.isExportEquals ? 'export=' : 'default', expressionName(statement.expression, sourceFile), statement, true);
      continue;
    }
    if (!isDeclarationExported(statement)) continue;
    const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const name = bindingName(declaration.name, sourceFile);
        add(isDefault ? 'default' : name, name, declaration, isDefault);
      }
    } else if (isNamedDeclaration(statement)) {
      const name = statement.name ? bindingName(statement.name, sourceFile) : 'default';
      add(isDefault ? 'default' : name, name === 'default' ? undefined : name, statement, isDefault);
    }
  }

  const visitCommonJs = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = commonJsExportTarget(node.left);
      if (target !== undefined) {
        if (target === 'default' && ts.isObjectLiteralExpression(node.right)) {
          for (const property of node.right.properties) {
            if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property)) {
              const name = bindingName(property.name, sourceFile);
              add(name, name, property, false);
            }
          }
        } else {
          const local = ts.isIdentifier(node.right) ? node.right.text : undefined;
          add(target, local, node, target === 'default');
        }
      }
    }
  };
  walkNodes(sourceFile, visitCommonJs);
  const seen = new Set<string>();
  return exports.filter((item) => {
    const key = `${item.exportedName}\0${item.localName ?? ''}\0${item.location.startLine}:${item.location.startColumn}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function walkNodes(root: ts.Node, visit: (node: ts.Node) => void): void {
  const stack: ts.Node[] = [root];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if (++visited > 500_000) throw new Error('TypeScript syntax tree exceeds the analysis node limit.');
    visit(node);
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => { children.push(child); });
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!);
  }
}

export function parseDiagnostics(sourceFile: ts.SourceFile, filePath: string): readonly AnalysisDiagnostic[] {
  const parseDiagnostics = (sourceFile as ts.SourceFile & { readonly parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  return parseDiagnostics.map((diagnostic) => {
    const severity = diagnostic.category === ts.DiagnosticCategory.Warning ? 'warning'
      : diagnostic.category === ts.DiagnosticCategory.Suggestion ? 'suggestion'
        : diagnostic.category === ts.DiagnosticCategory.Message ? 'message' : 'error';
    const message: string | readonly (string | ts.DiagnosticMessageChain)[] = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    const location = diagnostic.start === undefined ? undefined : locationAt(sourceFile, diagnostic.start, diagnostic.start + (diagnostic.length ?? 0), filePath);
    return { code: diagnostic.code, message, severity, ...(location ? { location } : {}) };
  });
}

export function locationOf(sourceFile: ts.SourceFile, node: ts.Node, filePath: string): SourceLocation {
  return locationAt(sourceFile, node.getStart(sourceFile), node.getEnd(), filePath);
}

function locationAt(sourceFile: ts.SourceFile, start: number, end: number, filePath: string): SourceLocation {
  const startPosition = sourceFile.getLineAndCharacterOfPosition(start);
  const endPosition = sourceFile.getLineAndCharacterOfPosition(end);
  return {
    path: filePath,
    startLine: startPosition.line + 1,
    startColumn: startPosition.character + 1,
    endLine: endPosition.line + 1,
    endColumn: endPosition.character + 1
  };
}

function describeSymbol(node: ts.Node, sourceFile: ts.SourceFile): { kind: SymbolKind; name: string; opensScope: boolean } | undefined {
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return { kind: 'class', name: node.name?.text ?? defaultName(node), opensScope: true };
  if (ts.isInterfaceDeclaration(node)) return { kind: 'interface', name: node.name.text, opensScope: true };
  if (ts.isTypeAliasDeclaration(node)) return { kind: 'type', name: node.name.text, opensScope: false };
  if (ts.isEnumDeclaration(node)) return { kind: 'enum', name: node.name.text, opensScope: true };
  if (ts.isFunctionDeclaration(node)) return { kind: 'function', name: node.name?.text ?? defaultName(node), opensScope: true };
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isConstructorDeclaration(node)) {
    return { kind: 'method', name: node.name ? bindingName(node.name, sourceFile) : 'constructor', opensScope: true };
  }
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return { kind: 'property', name: bindingName(node.name, sourceFile), opensScope: false };
  if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
    const name = bindingName(node.name, sourceFile);
    const initializer = 'initializer' in node ? node.initializer : undefined;
    return { kind: 'property', name, opensScope: initializer !== undefined && isFunctionLike(initializer) };
  }
  if (ts.isEnumMember(node)) return { kind: 'constant', name: bindingName(node.name, sourceFile), opensScope: false };
  if (ts.isModuleDeclaration(node)) return { kind: 'namespace', name: bindingName(node.name, sourceFile), opensScope: true };
  if (ts.isVariableDeclaration(node)) {
    const name = bindingName(node.name, sourceFile);
    if (node.initializer && ts.isClassExpression(node.initializer)) return { kind: 'class', name, opensScope: true };
    if (node.initializer && isFunctionLike(node.initializer)) return { kind: 'function', name, opensScope: true };
    const isConst = ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
    return { kind: isConst ? 'constant' : 'variable', name, opensScope: false };
  }
  return undefined;
}

function getSignature(node: ts.Node, info: { kind: SymbolKind; name: string }, sourceFile: ts.SourceFile): string | undefined {
  if (ts.isFunctionLike(node)) {
    const genericParameters = 'typeParameters' in node && node.typeParameters?.length
      ? `<${node.typeParameters.map((parameter) => parameter.name.text).join(', ')}>` : '';
    const parameters = node.parameters.map((parameter) => parameter.getText(sourceFile)).join(', ');
    const returnType = 'type' in node && node.type ? `: ${node.type.getText(sourceFile)}` : '';
    return `${info.name}${genericParameters}(${parameters})${returnType}`;
  }
  if (ts.isVariableDeclaration(node)) {
    if (node.initializer && isFunctionLike(node.initializer)) {
      return getSignature(node.initializer, info, sourceFile);
    }
    return node.type ? `${info.name}: ${node.type.getText(sourceFile)}` : info.name;
  }
  if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) return node.type ? `${info.name}${node.questionToken ? '?' : ''}: ${node.type.getText(sourceFile)}` : info.name;
  if (ts.isTypeAliasDeclaration(node)) return `${info.name} = ${node.type.getText(sourceFile)}`;
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isInterfaceDeclaration(node)) {
    const heritage = node.heritageClauses?.flatMap((clause) => clause.types.map((type) => `${clause.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends'} ${type.expression.getText(sourceFile)}`)) ?? [];
    return `${info.kind} ${info.name}${heritage.length ? ` ${heritage.join(' ')}` : ''}`;
  }
  if (ts.isEnumDeclaration(node)) return `enum ${info.name}`;
  return info.name;
}

function documentationSummary(node: ts.Node): string | undefined {
  if (!('jsDoc' in node) || !Array.isArray(node.jsDoc)) return undefined;
  const comments = node.jsDoc.map((doc) => {
    const comment = (doc as ts.JSDoc).comment;
    if (typeof comment === 'string') return comment;
    if (Array.isArray(comment)) return comment.map((part) => part.text).join('');
    return '';
  }).filter(Boolean);
  const summary = comments.join(' ').split(/\n\s*\n/)[0]?.trim();
  return summary || undefined;
}

function getDecoratorTexts(node: ts.Node, sourceFile: ts.SourceFile): readonly string[] {
  if (!ts.canHaveDecorators(node)) return [];
  return (ts.getDecorators(node) ?? []).map((decorator) => decorator.expression.getText(sourceFile));
}

function isDeclarationExported(node: ts.Node): boolean {
  if (hasModifier(node, ts.SyntaxKind.ExportKeyword) || hasModifier(node, ts.SyntaxKind.DefaultKeyword)) return true;
  if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)) {
    const statement = node.parent.parent;
    return ts.isVariableStatement(statement) && (hasModifier(statement, ts.SyntaxKind.ExportKeyword) || hasModifier(statement, ts.SyntaxKind.DefaultKeyword));
  }
  return false;
}

function isPublicMember(node: ts.Node): boolean {
  return !hasModifier(node, ts.SyntaxKind.PrivateKeyword) && !hasModifier(node, ts.SyntaxKind.ProtectedKeyword);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

function bindingName(name: ts.BindingName | ts.PropertyName, sourceFile: ts.SourceFile): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return name.expression.getText(sourceFile);
  return name.getText(sourceFile);
}

function isNamedDeclaration(node: ts.Statement): node is ts.FunctionDeclaration | ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.EnumDeclaration | ts.ModuleDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node);
}

function isFunctionLike(node: ts.Expression): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function defaultName(node: ts.Node): string {
  const { line } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
  return `default@${line + 1}`;
}

function expressionName(expression: ts.Expression, sourceFile: ts.SourceFile): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.getText(sourceFile);
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression) return expression.getText(sourceFile);
  if (ts.isParenthesizedExpression(expression)) return expressionName(expression.expression, sourceFile);
  return undefined;
}

function isModuleLoaderCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
}

function commonJsExportTarget(expression: ts.Expression): string | undefined {
  if (!ts.isPropertyAccessExpression(expression)) return undefined;
  if (ts.isIdentifier(expression.expression) && expression.expression.text === 'exports') return expression.name.text;
  if (ts.isPropertyAccessExpression(expression.expression)
    && ts.isIdentifier(expression.expression.expression) && expression.expression.expression.text === 'module'
    && expression.expression.name.text === 'exports') return expression.name.text;
  if (ts.isPropertyAccessExpression(expression.expression)
    && ts.isIdentifier(expression.expression.expression) && expression.expression.expression.text === 'module'
    && expression.expression.name.text === 'exports' && expression.name.text === 'default') return 'default';
  if (ts.isIdentifier(expression.expression) && expression.expression.text === 'module' && expression.name.text === 'exports') return 'default';
  return undefined;
}

function isCallTarget(node: ts.PropertyAccessExpression): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

function isWriteAccess(node: ts.PropertyAccessExpression): boolean {
  const parent = node.parent;
  return ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
}

function terminalName(name: string): string {
  const parts = name.split(/[.\[\]]/).filter(Boolean);
  return parts.at(-1) ?? name;
}

function indexSymbolsByName(symbols: readonly SymbolRecord[]): Map<string, SymbolRecord[]> {
  const map = new Map<string, SymbolRecord[]>();
  for (const symbol of symbols) {
    const candidates = map.get(symbol.name) ?? [];
    candidates.push(symbol);
    map.set(symbol.name, candidates);
  }
  return map;
}

function findSymbol(index: ReadonlyMap<string, readonly SymbolRecord[]>, name: string): SymbolRecord | undefined {
  return index.get(name)?.find((candidate) => ['function', 'method', 'class', 'interface', 'type', 'enum', 'constant', 'property', 'field'].includes(candidate.kind));
}

function makeReference(path: string, targetName: string, location: SourceLocation, kind: ReferenceRecord['kind'], resolvedSymbolId?: string): ReferenceRecord {
  const id = hashContent(`${path}\0${kind}\0${targetName}\0${location.startLine}:${location.startColumn}`);
  return { id, targetName, sourcePath: path, location, kind, ...(resolvedSymbolId ? { resolvedSymbolId } : {}) };
}

function deduplicateReferences(references: readonly ReferenceRecord[]): readonly ReferenceRecord[] {
  const unique = new Map<string, ReferenceRecord>();
  for (const reference of references) unique.set(reference.id, reference);
  return [...unique.values()].sort((left, right) => left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn || left.kind.localeCompare(right.kind));
}

function deduplicateRelationships(relationships: readonly SymbolRelationship[]): readonly SymbolRelationship[] {
  const unique = new Map<string, SymbolRelationship>();
  for (const relationship of relationships) {
    const key = `${relationship.kind}\0${relationship.fromSymbolId ?? ''}\0${relationship.toSymbolId ?? ''}\0${relationship.targetName}\0${relationship.location.startLine}:${relationship.location.startColumn}`;
    unique.set(key, relationship);
  }
  return [...unique.values()].sort((left, right) => left.location.startLine - right.location.startLine || left.location.startColumn - right.location.startColumn || left.kind.localeCompare(right.kind));
}
