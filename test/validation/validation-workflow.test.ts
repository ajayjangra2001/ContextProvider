import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyIndex, type IndexSnapshot } from '../../src/indexing/index-serializer';
import type { SymbolRecord } from '../../src/types';
import type { CommandRunner, CommandRunOptions, CommandRunResult } from '../../src/validation/command-runner';
import { detectCompileChecks, runCompileCheck } from '../../src/validation/compile-check';
import { detectLintChecks, runLintChecks } from '../../src/validation/lint-check';
import { validateArchitecture } from '../../src/validation/architecture-validator';
import { recommendTests } from '../../src/validation/test-runner';
import { parseGitStatus, ValidationWorkflow } from '../../src/validation/validation-workflow';

const roots: string[] = [];
async function fixture(): Promise<string> { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-validation-')); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

function fakeRunner(result: Partial<CommandRunResult> = {}): CommandRunner & { calls: CommandRunOptions[] } {
  const calls: CommandRunOptions[] = [];
  return { calls, run: async (options) => { calls.push(options); return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, ...result }; } };
}

function symbol(id: string, filePath: string, name: string, overrides: Partial<SymbolRecord> = {}): SymbolRecord {
  return { id, filePath, name, qualifiedName: name, kind: 'function', languageId: 'typescript', location: { path: filePath, startLine: 1, startColumn: 1, endLine: 4, endColumn: 1 }, exported: true, dependencies: [], decorators: [], testRelationships: [], ...overrides };
}

describe('validation workflow', () => {
  it('parses changed, untracked, and renamed files from NUL-delimited Git output', () => {
    expect(parseGitStatus(' M src/a.ts\0?? new file.ts\0R  src/new.ts\0src/old.ts\0')).toEqual(['new file.ts', 'src/a.ts', 'src/new.ts', 'src/old.ts']);
  });

  it('detects architecture boundary violations and graph impact with missing-test recommendations', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, '.contextprovider'), { recursive: true });
    await fs.writeFile(path.join(root, '.contextprovider', 'rules.json'), JSON.stringify({ version: 1, rules: [{ id: 'ui-no-infra', name: 'UI must not reach infrastructure', description: 'Respect the layer boundary.', kind: 'forbidden-dependencies', severity: 'error', enabled: true, fromPattern: 'src/ui/**', toPattern: 'src/infrastructure/**' }] }));
    const changed = symbol('ui:render', 'src/ui/view.ts', 'render');
    const caller = symbol('app:boot', 'src/app.ts', 'boot', { exported: false });
    const snapshot = emptyIndex() as IndexSnapshot;
    snapshot.symbols[changed.id] = changed; snapshot.symbols[caller.id] = caller;
    snapshot.dependencyEdges.dep = { fromPath: changed.filePath, toPath: 'src/infrastructure/db.ts', kind: 'import', symbolNames: [] };
    snapshot.callEdges.call = { callerSymbolId: caller.id, calleeSymbolId: changed.id, calleeName: 'render', location: { path: caller.filePath, startLine: 2, startColumn: 1, endLine: 2, endColumn: 6 }, isResolved: true };
    const result = await validateArchitecture(root, snapshot, ['src/ui/view.ts']);
    expect(result.state).toBe('fail');
    expect(result.affectedCallers).toContain('boot');
    expect(result.affectedFiles).toContain('src/app.ts');
    expect(result.requiredTests.some((item) => item.startsWith('Add or update tests'))).toBe(true);
    expect(result.issues[0]).toMatchObject({ severity: 'error', file: 'src/ui/view.ts' });
  });

  it('runs a detected TypeScript check through an injectable command runner', async () => {
    const root = await fixture();
    const tscPath = path.join(root, 'node_modules', 'typescript', 'bin');
    await fs.mkdir(tscPath, { recursive: true });
    await fs.writeFile(path.join(root, 'tsconfig.json'), '{}');
    await fs.writeFile(path.join(tscPath, 'tsc.js'), '');
    const commands = await detectCompileChecks(root);
    expect(commands[0]?.name).toBe('TypeScript type check');
    const runner = fakeRunner();
    const result = await runCompileCheck(commands[0]!, runner);
    expect(result.state).toBe('pass');
    expect(runner.calls[0]?.args).toContain('--noEmit');
  });

  it('turns compiler output into a file and line issue', async () => {
    const root = await fixture();
    const command = { name: 'TypeScript type check', command: 'node', args: ['tsc.js'], cwd: root, timeoutMs: 500 };
    const runner = fakeRunner({ exitCode: 2, stderr: 'src/broken.ts(7,3): error TS2322: Type mismatch.' });
    const result = await runCompileCheck(command, runner);
    expect(result.state).toBe('fail');
    expect(result.issues?.[0]).toMatchObject({ file: 'src/broken.ts', line: 7, severity: 'error' });
  });

  it('runs configured lint checks without fix flags using a mock command runner', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'node_modules', 'eslint', 'bin'), { recursive: true });
    await fs.writeFile(path.join(root, '.eslintrc.json'), '{}');
    await fs.writeFile(path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js'), '');
    await fs.writeFile(path.join(root, 'src.ts'), '');
    const commands = await detectLintChecks(root, ['src.ts']);
    const runner = fakeRunner();
    const result = await runLintChecks(commands, runner);
    expect(result[0]?.state).toBe('pass');
    expect(runner.calls[0]?.args).toContain('--no-fix');
    expect(runner.calls[0]?.args).not.toContain('--fix');
  });

  it('recommends a local targeted test when safely identifiable', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'node_modules', 'vitest'), { recursive: true });
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }));
    await fs.writeFile(path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), '');
    await fs.writeFile(path.join(root, 'src', 'feature.test.ts'), '');
    const result = await recommendTests(root, ['src/feature.ts'], [], emptyIndex());
    expect(result.runnableFiles).toEqual(['src/feature.test.ts']);
    expect(result.command?.name).toBe('Vitest');
  });

  it('cancels before running checks when the user cancels progress', async () => {
    const root = await fixture();
    const runner = fakeRunner();
    const workflow = new ValidationWorkflow({ workspaceRoot: root, indexPath: path.join(root, 'index.json'), runner });
    const controller = new AbortController(); controller.abort();
    const report = await workflow.run([], controller.signal);
    expect(report.cancelled).toBe(true);
    expect(runner.calls).toHaveLength(0);
  });

  it('never starts C# builds or tests when approval callbacks are absent', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'node_modules', 'typescript', 'bin'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'vitest'), { recursive: true });
    await fs.mkdir(path.join(root, 'test'), { recursive: true });
    await fs.writeFile(path.join(root, 'tsconfig.json'), '{}');
    await fs.writeFile(path.join(root, 'node_modules', 'typescript', 'bin', 'tsc.js'), '');
    await fs.writeFile(path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), '');
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }));
    await fs.writeFile(path.join(root, 'Test.csproj'), '<Project />');
    await fs.writeFile(path.join(root, 'test', 'change.test.ts'), '');
    const runner = fakeRunner({ stdout: '?? test/change.test.ts\0' });
    const workflow = new ValidationWorkflow({ workspaceRoot: root, indexPath: path.join(root, 'missing-index.json'), runner });
    const report = await workflow.run();
    expect(report.checks.find((check) => check.name === 'C# build')?.state).toBe('skipped');
    expect(report.tests).toBe('skipped');
    expect(runner.calls.map((call) => call.args[0])).not.toContain('build');
    expect(runner.calls.map((call) => call.command)).not.toContain('dotnet');
    expect(runner.calls.some((call) => call.args.some((arg) => arg.includes('vitest.mjs')))).toBe(false);
  });
});
