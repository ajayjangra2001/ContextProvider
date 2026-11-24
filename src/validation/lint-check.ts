import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ValidationCheckResult, ValidationIssue } from '../types';
import type { CommandRunner } from './command-runner';
import { toCheckResult } from './compile-check';

export interface LintCheckCommand { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly timeoutMs: number; }

export async function detectLintChecks(workspaceRoot: string, changedFiles: readonly string[]): Promise<readonly LintCheckCommand[]> {
  if (!changedFiles.length) return [];
  const files = changedFiles.filter((item) => !item.startsWith('-'));
  const checks: LintCheckCommand[] = [];
  const eslintCli = path.join(workspaceRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (files.length && await hasEslintConfig(workspaceRoot) && await exists(eslintCli)) {
    checks.push({ name: 'ESLint', command: process.execPath, args: [eslintCli, '--no-fix', '--', ...files], cwd: workspaceRoot, timeoutMs: 60_000 });
  }
  const prettierCli = await findPrettierCli(workspaceRoot);
  if (files.length && await hasPrettierConfig(workspaceRoot) && prettierCli) {
    checks.push({ name: 'Prettier', command: process.execPath, args: [prettierCli, '--check', '--', ...files], cwd: workspaceRoot, timeoutMs: 60_000 });
  }
  return checks;
}

export async function runLintChecks(commands: readonly LintCheckCommand[], runner: CommandRunner, signal?: AbortSignal): Promise<readonly ValidationCheckResult[]> {
  const results: ValidationCheckResult[] = [];
  for (const command of commands) {
    if (signal?.aborted) { results.push({ name: command.name, state: 'cancelled', command: command.command, details: 'Cancelled by the user.' }); break; }
    const started = Date.now();
    const result = await runner.run({ ...command, signal });
    const check = toCheckResult(command.name, command.command, result, Date.now() - started);
    const issues = parseLintIssues(`${result.stdout}\n${result.stderr}`);
    results.push({ ...check, ...(issues.length ? { issues } : {}) });
  }
  return results;
}

function parseLintIssues(output: string): readonly ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.*?):(\d+):(\d+):\s*(error|warning)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    issues.push({ description: match[5] ?? 'Lint diagnostic.', file: match[1], line: Number(match[2]), severity: match[4] === 'error' ? 'error' : 'warning', recommendedAction: 'Apply the lint recommendation without automatic file modifications, then rerun validation.' });
    if (issues.length >= 100) break;
  }
  return issues;
}

export async function hasEslintConfig(root: string): Promise<boolean> {
  if (await readPackageConfig(root, 'eslintConfig')) return true;
  return existsAny(root, ['eslint.config.js', 'eslint.config.cjs', 'eslint.config.mjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yaml', '.eslintrc.yml']);
}

export async function hasPrettierConfig(root: string): Promise<boolean> {
  if (await readPackageConfig(root, 'prettier')) return true;
  return existsAny(root, ['.prettierrc', '.prettierrc.json', '.prettierrc.yml', '.prettierrc.yaml', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs']);
}

async function findPrettierCli(root: string): Promise<string | undefined> {
  for (const name of ['prettier.cjs', 'prettier.js']) {
    const candidate = path.join(root, 'node_modules', 'prettier', 'bin', name);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}
async function readPackageConfig(root: string, key: string): Promise<boolean> {
  try { const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as Record<string, unknown>; return key in pkg; }
  catch { return false; }
}
async function existsAny(root: string, names: readonly string[]): Promise<boolean> { for (const name of names) if (await exists(path.join(root, name))) return true; return false; }
async function exists(filePath: string): Promise<boolean> { try { await fs.access(filePath); return true; } catch { return false; } }
