import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IndexSnapshot } from '../indexing/index-serializer';
import type { ValidationCheckResult } from '../types';
import type { CommandRunner } from './command-runner';
import { toCheckResult } from './compile-check';

export interface TestRecommendation {
  readonly requiredTests: readonly string[];
  readonly runnableFiles: readonly string[];
  readonly command?: { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly timeoutMs: number };
}

/** Finds existing tests using index relationships and conventional test paths. */
export async function recommendTests(root: string, changedFiles: readonly string[], affectedSymbolIds: readonly string[], snapshot?: IndexSnapshot): Promise<TestRecommendation> {
  const affectedIds = new Set(affectedSymbolIds);
  const indexedTests = (snapshot ? Object.values(snapshot.testRecords) : [])
    .filter((test) => test.targetSymbolIds.some((id) => affectedIds.has(id)))
    .map((test) => test.path);
  const candidates = new Set<string>([...indexedTests, ...changedFiles.filter(isTestPath)]);
  for (const file of changedFiles) {
    const extension = path.extname(file);
    const base = file.slice(0, -extension.length);
    for (const candidate of [`${base}.test${extension}`, `${base}.spec${extension}`, path.join('test', `${path.basename(base)}.test${extension}`), path.join('tests', `${path.basename(base)}.test${extension}`)]) candidates.add(candidate);
  }
  const runnableFiles: string[] = [];
  const indexedTestPaths = new Set(indexedTests);
  for (const file of [...candidates].sort()) if ((isTestPath(file) || indexedTestPaths.has(file)) && await exists(path.resolve(root, file))) runnableFiles.push(file);
  const requiredTests = new Set<string>([...runnableFiles]);
  if (!requiredTests.size) {
    for (const test of indexedTests) requiredTests.add(test);
    if (!requiredTests.size && changedFiles.length) requiredTests.add(`Add focused regression tests for ${changedFiles.slice(0, 5).join(', ')}.`);
  }

  const command = await buildCommand(root, runnableFiles);
  return { requiredTests: [...requiredTests].sort(), runnableFiles, ...(command ? { command } : {}) };
}

export async function runTargetedTests(recommendation: TestRecommendation, runner: CommandRunner, signal?: AbortSignal): Promise<ValidationCheckResult> {
  if (!recommendation.command) return { name: 'Targeted tests', state: 'unavailable', details: 'No safe local test command was identified.' };
  const started = Date.now();
  const result = await runner.run({ ...recommendation.command, signal });
  return toCheckResult('Targeted tests', recommendation.command.command, result, Date.now() - started);
}

function isTestPath(filePath: string): boolean {
  return /(?:^|[\\/])(?:test|tests|__tests__)(?:[\\/]|$)/i.test(filePath)
    || /(?:^|[._-])(?:test|tests|spec)(?:[._-]|$)/i.test(filePath)
    || /(?:Tests?|Specs?)\.[^.]+$/.test(filePath)
    || /Tests?\.csproj$/i.test(filePath);
}

async function buildCommand(root: string, files: readonly string[]): Promise<TestRecommendation['command']> {
  if (!files.length || files.some((file) => file.startsWith('-'))) return undefined;
  const packageConfig = await readPackage(root);
  const dependencies = { ...packageConfig?.dependencies, ...packageConfig?.devDependencies };
  const vitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
  if (dependencies?.vitest && await exists(vitest)) return { name: 'Vitest', command: process.execPath, args: [vitest, 'run', ...files], cwd: root, timeoutMs: 120_000 };
  const jest = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js');
  if (dependencies?.jest && await exists(jest)) return { name: 'Jest', command: process.execPath, args: [jest, '--runInBand', '--runTestsByPath', ...files], cwd: root, timeoutMs: 120_000 };
  const csProject = files.find((file) => /Tests?\.csproj$/i.test(file)) ?? await findDotnetTestProject(root, files);
  if (csProject) return { name: '.NET tests', command: 'dotnet', args: ['test', csProject, '--no-restore', '--no-build'], cwd: root, timeoutMs: 180_000 };
  return undefined;
}

async function findDotnetTestProject(root: string, testFiles: readonly string[]): Promise<string | undefined> {
  const queue = [root]; const projects: string[] = [];
  const ignored = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'out', 'build', 'vendor']);
  while (queue.length && projects.length < 100) {
    const directory = queue.shift()!;
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name.toLowerCase())) queue.push(full);
      else if (entry.isFile() && /\.csproj$/i.test(entry.name) && /test/i.test(`${directory}/${entry.name}`)) projects.push(full);
    }
  }
  const testDirs = testFiles.map((file) => path.dirname(path.resolve(root, file)));
  return projects.sort((a, b) => {
    const score = (project: string): number => testDirs.reduce((sum, dir) => sum + (dir.startsWith(path.dirname(project)) ? 1 : 0), 0);
    return score(b) - score(a) || a.localeCompare(b);
  }).map((project) => path.relative(root, project))[0];
}

async function readPackage(root: string): Promise<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | undefined> {
  try { return JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }; } catch { return undefined; }
}
async function exists(filePath: string): Promise<boolean> { try { await fs.access(filePath); return true; } catch { return false; } }
