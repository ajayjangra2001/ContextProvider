import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CallGraph } from '../../src/analysis/call-graph';
import { DependencyGraph } from '../../src/analysis/dependency-graph';
import { ImportResolver } from '../../src/analysis/import-resolver';
import { TypeScriptAnalyzer } from '../../src/analysis/typescript-analyzer';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-analysis-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('TypeScriptAnalyzer', () => {
  it('extracts documented classes, fields, methods, decorators, signatures, and stable IDs', async () => {
    const source = `/** Service handles a task. */
@sealed
export class Service {
  /** Current value. */
  readonly value: number = 1;
  run(input: string): string { return input.toUpperCase(); }
}`;
    const filePath = await writeFixture('src/service.ts', source);
    const analyzer = new TypeScriptAnalyzer({ workspaceRoot: root });
    const first = await analyzer.analyze(document(filePath, source), token());
    const second = await analyzer.analyze(document(filePath, source), token());
    const service = first.symbols.find((symbol) => symbol.name === 'Service');
    const value = first.symbols.find((symbol) => symbol.name === 'value');
    const run = first.symbols.find((symbol) => symbol.name === 'run');

    expect(service).toMatchObject({ kind: 'class', exported: true, documentationSummary: 'Service handles a task.', decorators: ['sealed'] });
    expect(value).toMatchObject({ kind: 'property', exported: true, documentationSummary: 'Current value.', signature: 'value: number' });
    expect(run).toMatchObject({ kind: 'method', signature: 'run(input: string): string' });
    expect(first.symbols.map((symbol) => symbol.id)).toEqual(second.symbols.map((symbol) => symbol.id));
    expect(first.symbols.every((symbol) => symbol.filePath === 'src/service.ts')).toBe(true);
    expect(run?.location.startLine).toBe(6);
  });

  it('records interface implementation, type references, method calls, and property access', async () => {
    const source = `interface Worker { run(): string }
export class Agent implements Worker {
  label = 'agent';
  run(): string { return this.format(this.label); }
  format(value: string): string { return value.trim(); }
}`;
    const filePath = await writeFixture('agent.ts', source);
    const analysis = await new TypeScriptAnalyzer({ workspaceRoot: root }).analyze(document(filePath, source), token());
    expect(analysis.relationships.some((relation) => relation.kind === 'implements' && relation.targetName === 'Worker')).toBe(true);
    expect(analysis.references.some((reference) => reference.kind === 'type' && reference.targetName === 'Worker')).toBe(true);
    expect(analysis.callEdges.some((edge) => edge.calleeName === 'this.format' && edge.isResolved)).toBe(true);
    expect(analysis.relationships.some((relation) => relation.kind === 'property-access' && relation.targetName === 'this.label')).toBe(true);
    const graph = new CallGraph(analysis.callEdges);
    const run = analysis.symbols.find((symbol) => symbol.qualifiedName === 'Agent.run');
    expect(run).toBeDefined();
    expect(graph.getCallsFrom(run!.id)).toHaveLength(1);
  });

  it('resolves imported functions, aliases, exports, and directory barrel files', async () => {
    const mathPath = await writeFixture('src/math/add.ts', 'export function add(left: number, right: number): number { return left + right; }');
    await writeFixture('src/math/index.ts', `export { add } from './add';`);
    const appSource = `import { add as sum } from './math';
export function total(): number { return sum(2, 3); }`;
    const appPath = await writeFixture('src/app.ts', appSource);
    const analysis = await new TypeScriptAnalyzer({ workspaceRoot: root }).analyze(document(appPath, appSource), token());

    expect(analysis.imports[0]).toMatchObject({ specifier: './math', importedNames: ['add'], resolvedPath: 'src/math/index.ts' });
    expect(analysis.references.some((reference) => reference.kind === 'import' && reference.targetName === './math')).toBe(true);
    expect(analysis.exports).toContainEqual(expect.objectContaining({ exportedName: 'total', localName: 'total' }));
    expect(analysis.dependencyEdges).toContainEqual(expect.objectContaining({ fromPath: 'src/app.ts', toPath: 'src/math/index.ts', kind: 'import' }));
    const total = analysis.symbols.find((symbol) => symbol.name === 'total');
    expect(analysis.callEdges).toContainEqual(expect.objectContaining({ calleeName: 'sum', callerSymbolId: total?.id }));
    expect(total?.dependencies).toContain('src/math/index.ts');
    expect(mathPath.endsWith('add.ts')).toBe(true);
  });

  it('resolves tsconfig path aliases', async () => {
    await mkdir(path.join(root, 'src', 'shared'), { recursive: true });
    await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@shared/*': ['src/shared/*'] } } }));
    await writeFixture('src/shared/value.ts', 'export const value = 1;');
    const resolver = new ImportResolver(root);
    await expect(resolver.resolveImport('@shared/value', path.join(root, 'src', 'main.ts'))).resolves.toBe(path.join(root, 'src', 'shared', 'value.ts').replace(/\\/g, '/'));
  });

  it('recognizes circular relative imports in the dependency graph', async () => {
    const aPath = await writeFixture('a.ts', `import { b } from './b'; export const a = b;`);
    const bPath = await writeFixture('b.ts', `import { a } from './a'; export const b = a;`);
    const analyzer = new TypeScriptAnalyzer({ workspaceRoot: root });
    const a = await analyzer.analyze(document(aPath, await readFixture('a.ts')), token());
    const b = await analyzer.analyze(document(bPath, await readFixture('b.ts')), token());
    const graph = new DependencyGraph([...a.dependencyEdges, ...b.dependencyEdges]);
    expect(graph.findCycles()).toEqual([['a.ts', 'b.ts']]);
  });

  it('returns parser diagnostics and partial symbols for invalid TypeScript', async () => {
    const source = 'export function broken( { return 1; }';
    const filePath = await writeFixture('broken.ts', source);
    const analysis = await new TypeScriptAnalyzer({ workspaceRoot: root }).analyze(document(filePath, source), token());
    expect(analysis.diagnostics.length).toBeGreaterThan(0);
    expect(analysis.file.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(analysis.symbols).toBeDefined();
  });

  it('extracts CommonJS require and export assignments', async () => {
    const source = `const dependency = require('./dependency');
function run() { return dependency.value; }
module.exports = { run };`;
    const filePath = await writeFixture('common.cjs', source);
    const analysis = await new TypeScriptAnalyzer({ workspaceRoot: root }).analyze(document(filePath, source), token());
    expect(analysis.imports).toContainEqual(expect.objectContaining({ specifier: './dependency', form: 'commonjs' }));
    expect(analysis.exports).toContainEqual(expect.objectContaining({ exportedName: 'run', localName: 'run' }));
    expect(analysis.symbols.find((symbol) => symbol.name === 'run')?.exported).toBe(true);
  });

  it('caps retained symbols for generated high-symbol-count files', async () => {
    const source = Array.from({ length: 2_100 }, (_, index) => `function generated${index}() { return ${index}; }`).join('\n');
    const filePath = await writeFixture('generated.ts', source);
    const analysis = await new TypeScriptAnalyzer({ workspaceRoot: root }).analyze(document(filePath, source), token());
    expect(analysis.symbols).toHaveLength(2_000);
  });
});

async function writeFixture(relativePath: string, contents: string): Promise<string> {
  const absolutePath = path.join(root, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents, 'utf8');
  return absolutePath;
}

async function readFixture(relativePath: string): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  return readFile(path.join(root, relativePath), 'utf8');
}

function document(filePath: string, contents: string): vscode.TextDocument {
  return {
    uri: { fsPath: filePath },
    languageId: path.extname(filePath) === '.js' ? 'javascript' : 'typescript',
    version: 1,
    isDirty: false,
    getText: () => contents
  } as vscode.TextDocument;
}

function token(): vscode.CancellationToken {
  return { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) } as vscode.CancellationToken;
}
