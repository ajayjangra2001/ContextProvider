import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CSharpAnalyzer } from '../../src/analysis/csharp-analyzer';
import { ImportResolver } from '../../src/analysis/import-resolver';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-csharp-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('CSharpAnalyzer', () => {
  it('extracts interfaces, implementations, methods, calls, attributes, docs, and visibility', async () => {
    const source = `using System;
namespace Demo.Core;
/// Runs an operation.
[Serializable]
public interface IRunner { void Run(); }
internal class Runner : IRunner {
  public void Run() { Work(); }
  private void Work() { }
}`;
    const filePath = await writeFixture('Runner.cs', source);
    const analyzer = new CSharpAnalyzer({ workspaceRoot: root });
    expect(analyzer.canAnalyze({ fsPath: filePath } as vscode.Uri)).toBe(true);
    expect(analyzer.canAnalyze({ fsPath: `${filePath}.ts` } as vscode.Uri)).toBe(false);
    const analysis = await analyzer.analyze(document(filePath, source), token());
    const iface = analysis.symbols.find((symbol) => symbol.name === 'IRunner');
    const run = analysis.symbols.find((symbol) => symbol.qualifiedName.endsWith('Runner.Run'));

    expect(iface).toMatchObject({ kind: 'interface', accessModifier: 'public', documentationSummary: 'Runs an operation.', decorators: ['Serializable'] });
    expect(analysis.relationships).toContainEqual(expect.objectContaining({ kind: 'implements', targetName: 'IRunner' }));
    expect(run).toMatchObject({ kind: 'method', accessModifier: 'public' });
    expect(analysis.callEdges).toContainEqual(expect.objectContaining({ calleeName: 'Work', isResolved: true }));
    expect(analysis.file.languageId).toBe('csharp');
  });

  it('extracts class inheritance and reports type references', async () => {
    const source = `namespace Demo;
public class Base { }
public interface IWorker { }
public class Worker : Base, IWorker { }`;
    const filePath = await writeFixture('Worker.cs', source);
    const analysis = await new CSharpAnalyzer({ workspaceRoot: root }).analyze(document(filePath, source), token());
    expect(analysis.relationships).toContainEqual(expect.objectContaining({ kind: 'extends', targetName: 'Base' }));
    expect(analysis.relationships).toContainEqual(expect.objectContaining({ kind: 'implements', targetName: 'IWorker' }));
    expect(analysis.references.filter((reference) => reference.kind === 'type')).toHaveLength(2);
  });

  it('resolves namespace dependencies through the shared local import resolver', async () => {
    const resolver = new ImportResolver(root);
    const contractsText = 'namespace Demo.Contracts; public interface IContract { }';
    const contractsPath = await writeFixture('Contracts.cs', contractsText);
    const appText = 'using Demo.Contracts; namespace Demo.App; public class Service : IContract { }';
    const appPath = await writeFixture('Service.cs', appText);
    const analyzer = new CSharpAnalyzer({ workspaceRoot: root, importResolver: resolver });
    await analyzer.analyze(document(contractsPath, contractsText), token());
    const app = await analyzer.analyze(document(appPath, appText), token());
    expect(app.imports).toContainEqual(expect.objectContaining({ specifier: 'Demo.Contracts', form: 'using', resolvedPath: 'Contracts.cs' }));
    expect(app.dependencyEdges).toContainEqual(expect.objectContaining({ fromPath: 'Service.cs', toPath: 'Contracts.cs', kind: 'namespace' }));
  });

  it('handles generic, partial, async, and extension method declarations', async () => {
    const firstText = `namespace Demo;
public partial class Box<T> {
  private T _value;
  public async Task<T> GetAsync() { return await Task.FromResult(_value); }
}`;
    const secondText = 'namespace Demo; public partial class Box<T> { public T Value { get; set; } }';
    const extensionText = 'namespace Demo; public static class TextExtensions { public static string Normalize(this string value) => value.Trim(); }';
    const firstPath = await writeFixture('Box.Part1.cs', firstText);
    const secondPath = await writeFixture('Box.Part2.cs', secondText);
    const extensionPath = await writeFixture('TextExtensions.cs', extensionText);
    const analyzer = new CSharpAnalyzer({ workspaceRoot: root });
    const first = await analyzer.analyze(document(firstPath, firstText), token());
    const second = await analyzer.analyze(document(secondPath, secondText), token());
    const extension = await analyzer.analyze(document(extensionPath, extensionText), token());
    const firstBox = first.symbols.find((symbol) => symbol.name === 'Box');
    const secondBox = second.symbols.find((symbol) => symbol.name === 'Box');
    expect(firstBox?.id).toBe(secondBox?.id);
    expect(firstBox).toMatchObject({ kind: 'class', isPartial: true, qualifiedName: 'Demo.Box<T>' });
    expect(first.symbols.find((symbol) => symbol.name === 'GetAsync')).toMatchObject({ isAsync: true, kind: 'method' });
    expect(extension.symbols.find((symbol) => symbol.name === 'Normalize')).toMatchObject({ isExtensionMethod: true, accessModifier: 'public' });
  });

  it('returns structural diagnostics for invalid C# without throwing', async () => {
    const source = 'namespace Demo { public class Broken { public void Run() { }';
    const filePath = await writeFixture('Broken.cs', source);
    const analysis = await new CSharpAnalyzer({ workspaceRoot: root }).analyze(document(filePath, source), token());
    expect(analysis.diagnostics.length).toBeGreaterThan(0);
    expect(analysis.symbols.some((symbol) => symbol.name === 'Broken')).toBe(true);
  });
});

async function writeFixture(relativePath: string, contents: string): Promise<string> {
  const absolutePath = path.join(root, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents, 'utf8');
  return absolutePath;
}

function document(filePath: string, contents: string): vscode.TextDocument {
  return {
    uri: { fsPath: filePath }, languageId: 'csharp', version: 1, isDirty: false, getText: () => contents
  } as vscode.TextDocument;
}

function token(): vscode.CancellationToken {
  return { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) } as vscode.CancellationToken;
}
