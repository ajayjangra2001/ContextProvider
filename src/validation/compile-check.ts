import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ValidationCheckResult, ValidationIssue } from '../types';
import type { CommandRunner, CommandRunResult } from './command-runner';

export interface CompileCheckCommand { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly timeoutMs: number; }

export async function detectCompileChecks(workspaceRoot: string): Promise<readonly CompileCheckCommand[]> {
  const checks: CompileCheckCommand[] = [];
  const tsconfig = path.join(workspaceRoot, 'tsconfig.json');
  const tsc = path.join(workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  const tscJs = `${tsc}.js`;
  if (await exists(tsconfig) && await exists(tscJs)) checks.push({ name: 'TypeScript type check', command: process.execPath, args: [tscJs, '--noEmit', '--project', tsconfig], cwd: workspaceRoot, timeoutMs: 60_000 });

  const projects = await findDotnetProjects(workspaceRoot);
  if (projects.length) {
    const solutions = projects.filter((item) => item.endsWith('.sln') || item.endsWith('.slnx'));
    const target = (solutions.length ? solutions : projects).sort((a, b) => a.localeCompare(b))[0]!;
    checks.push({ name: 'C# build', command: 'dotnet', args: ['build', target, '--no-restore'], cwd: workspaceRoot, timeoutMs: 180_000 });
  }
  return checks;
}

export async function runCompileCheck(command: CompileCheckCommand, runner: CommandRunner, signal?: AbortSignal): Promise<ValidationCheckResult> {
  const started = Date.now();
  const result = await runner.run({ ...command, signal });
  const check = toCheckResult(command.name, command.command, result, Date.now() - started);
  const issues = parseCompilerIssues(`${result.stdout}\n${result.stderr}`);
  return { ...check, ...(issues.length ? { issues } : {}) };
}

function parseCompilerIssues(output: string): readonly ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.*)\((\d+),(\d+)\):\s*(error|warning)\s+TS\d+:\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    issues.push({ description: match[5] ?? 'TypeScript diagnostic.', file: match[1], line: Number(match[2]), severity: match[4] === 'error' ? 'error' : 'warning', recommendedAction: 'Resolve the compiler diagnostic, then rerun the type check.' });
    if (issues.length >= 100) break;
  }
  return issues;
}

export function toCheckResult(name: string, command: string, result: CommandRunResult, durationMs: number): ValidationCheckResult {
  const state = result.cancelled ? 'cancelled' : result.spawnError ? 'unavailable' : result.timedOut || result.exitCode !== 0 ? 'fail' : 'pass';
  const details = result.cancelled ? 'Cancelled by the user.' : result.spawnError ? 'The local command could not be started.' : result.timedOut ? 'The command exceeded its time limit.' : result.exitCode === 0 ? undefined : `Command exited with code ${String(result.exitCode)}.`;
  return { name, state, command, durationMs, ...(details ? { details } : {}) };
}

async function findDotnetProjects(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue = [root];
  const ignored = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'out', 'build', 'vendor']);
  while (queue.length && found.length < 100) {
    const directory = queue.shift()!;
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) { if (!ignored.has(entry.name.toLowerCase())) queue.push(path.join(directory, entry.name)); }
      else if (/\.(?:sln|slnx|csproj)$/i.test(entry.name)) found.push(path.join(directory, entry.name));
    }
  }
  return found.sort((a, b) => a.localeCompare(b));
}

async function exists(filePath: string): Promise<boolean> { try { await fs.access(filePath); return true; } catch { return false; } }
