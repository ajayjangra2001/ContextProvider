import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ValidationCheckResult, ValidationCheckState, ValidationIssue, ValidationReport } from '../types';
import { normalizePath } from '../utils/paths';
import { deserializeIndex, type IndexSnapshot } from '../indexing/index-serializer';
import { detectCompileChecks, runCompileCheck } from './compile-check';
import type { CommandRunner } from './command-runner';
import { NodeCommandRunner } from './command-runner';
import { detectLintChecks, runLintChecks } from './lint-check';
import { validateArchitecture } from './architecture-validator';
import { recommendTests, runTargetedTests } from './test-runner';

export interface ValidationWorkflowOptions {
  readonly workspaceRoot: string;
  readonly indexPath: string;
  readonly runner?: CommandRunner;
  readonly confirmBuild?: (name: string) => Promise<boolean>;
  readonly confirmTests?: (name: string) => Promise<boolean>;
  readonly onReport?: (report: ValidationReport) => void;
}

/** Read-only project validation; builds and tests require explicit callbacks that approve execution. */
export class ValidationWorkflow {
  private readonly runner: CommandRunner;
  public constructor(private readonly options: ValidationWorkflowOptions) { this.runner = options.runner ?? new NodeCommandRunner(); }

  public async run(dirtyFiles: readonly string[] = [], signal?: AbortSignal): Promise<ValidationReport> {
    const checks: ValidationCheckResult[] = [];
    const issues: ValidationIssue[] = [];
    let changedFiles = [...new Set(dirtyFiles.map(normalizePath))].sort();
    if (signal?.aborted) return this.finish(emptyReport(changedFiles, issues, checks, true));
    try {
      const git = await this.runner.run({ command: 'git', args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'], cwd: this.options.workspaceRoot, timeoutMs: 10_000, signal });
      if (git.exitCode === 0) changedFiles = [...new Set([...changedFiles, ...parseGitStatus(git.stdout)])].sort();
      else issues.push({ description: 'Git status was unavailable; only unsaved workspace files are included.', severity: 'info', recommendedAction: 'Verify the changed file list before relying on impact results.' });
    } catch {
      issues.push({ description: 'Git change detection failed.', severity: 'warning', recommendedAction: 'Review changed files manually before relying on impact results.' });
    }

    if (signal?.aborted) return this.finish(emptyReport(changedFiles, issues, checks, true));
    const snapshot = await readSnapshot(this.options.indexPath);
    const architecture = await validateArchitecture(this.options.workspaceRoot, snapshot, changedFiles);
    issues.push(...architecture.issues);

    const compileCommands = await detectCompileChecks(this.options.workspaceRoot);
    if (!compileCommands.length) checks.push({ name: 'Compile/type check', state: 'unavailable', details: 'No local TypeScript compiler configuration or C# project was detected.' });
    for (const command of compileCommands) {
      if (signal?.aborted) break;
      const isBuild = command.name === 'C# build';
      if (isBuild && !await (this.options.confirmBuild?.(command.name) ?? Promise.resolve(false))) {
        checks.push({ name: command.name, state: 'skipped', command: command.command, details: 'Build was not approved.' });
        continue;
      }
      const check = await runCompileCheck(command, this.runner, signal);
      checks.push(check);
      issues.push(...(check.issues ?? []));
    }

    if (!signal?.aborted) {
      const existingFiles = await existingChangedFiles(this.options.workspaceRoot, changedFiles);
      const lintCommands = await detectLintChecks(this.options.workspaceRoot, existingFiles);
      if (!lintCommands.length) checks.push({ name: 'Lint/format', state: 'unavailable', details: 'No configured local ESLint or Prettier check was detected for changed files.' });
      else {
        const lintResults = await runLintChecks(lintCommands, this.runner, signal);
        checks.push(...lintResults);
        for (const check of lintResults) issues.push(...(check.issues ?? []));
      }
    }

    const tests = await recommendTests(this.options.workspaceRoot, changedFiles, architecture.affectedSymbols, snapshot);
    if (signal?.aborted) checks.push({ name: 'Targeted tests', state: 'cancelled', details: 'Cancelled before tests could start.' });
    else if (tests.command) {
      if (await (this.options.confirmTests?.(tests.command.name) ?? Promise.resolve(false))) checks.push(await runTargetedTests(tests, this.runner, signal));
      else checks.push({ name: 'Targeted tests', state: 'skipped', command: tests.command.command, details: 'Tests were not approved.' });
    } else checks.push({ name: 'Targeted tests', state: 'unavailable', details: 'No safely identifiable local test command was found.' });

    for (const check of checks) {
      if (check.state === 'fail' && !check.issues?.length) issues.push({ description: `${check.name} failed${check.details ? `: ${check.details}` : '.'}`, severity: 'error', recommendedAction: 'Review the local command output, correct the reported issue, and validate again.' });
      else if (check.state === 'unavailable') issues.push({ description: `${check.name} could not run: ${check.details ?? 'not configured.'}`, severity: 'info', recommendedAction: 'Configure or install the project-local tool if this check is required.' });
      else if (check.state === 'skipped') issues.push({ description: `${check.name} was skipped: ${check.details ?? 'not approved.'}`, severity: 'info', recommendedAction: 'Run validation again and approve this check when ready.' });
    }
    for (const recommendation of tests.requiredTests.filter((item) => item.startsWith('Add or update tests'))) {
      issues.push({ description: recommendation, severity: 'warning', recommendedAction: 'Add a focused regression test for the changed behavior.' });
    }

    const report: ValidationReport = {
      changedFiles,
      compile: aggregate(checks.filter((check) => check.name === 'TypeScript type check' || check.name === 'C# build' || check.name === 'Compile/type check')),
      lint: aggregate(checks.filter((check) => check.name === 'ESLint' || check.name === 'Prettier' || check.name === 'Lint/format')),
      architecture: architecture.state,
      architectureViolationCount: architecture.issues.filter((issue) => issue.file !== undefined).length,
      tests: aggregate(checks.filter((check) => check.name === 'Targeted tests')),
      affectedSymbols: architecture.affectedSymbols.length,
      affectedCallers: architecture.affectedCallers,
      affectedImplementations: architecture.affectedImplementations,
      affectedFiles: architecture.affectedFiles,
      requiredTests: tests.requiredTests,
      riskLevel: architecture.riskLevel,
      checks,
      issues,
      cancelled: Boolean(signal?.aborted || checks.some((check) => check.state === 'cancelled'))
    };
    return this.finish(report);
  }

  private finish(report: ValidationReport): ValidationReport { this.options.onReport?.(report); return report; }
}

export function parseGitStatus(output: string): string[] {
  const records = output.split('\0');
  const paths = new Set<string>();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    const status = record.slice(0, 2);
    paths.add(normalizePath(record.slice(3)));
    if (status.includes('R') || status.includes('C')) {
      const previous = records[index + 1];
      if (previous) paths.add(normalizePath(previous));
      index += 1;
    }
  }
  return [...paths].sort();
}

export function formatValidationReport(report: ValidationReport): string {
  const lines = [
    'VALIDATION REPORT',
    `- Compile: ${report.compile}`,
    `- Lint: ${report.lint}`,
    `- Architecture: ${report.architecture}`,
    `- Risk: ${report.riskLevel}`,
    `- Changed files: ${report.changedFiles.length}`,
    `- Affected symbols: ${report.affectedSymbols}`,
    `- Affected callers: ${report.affectedCallers.length}`,
    `- Affected implementations: ${report.affectedImplementations.length}`,
    `- Required tests: ${report.requiredTests.length}`,
    `- Tests: ${report.tests}`,
    'Issues:'
  ];
  if (!report.issues.length) lines.push('  - None.');
  else for (const issue of report.issues) lines.push(`  - ${issue.description}${issue.file ? ` | ${issue.file}${issue.line ? `:${issue.line}` : ''}` : ''} | ${issue.severity} | Recommended: ${issue.recommendedAction}`);
  if (report.cancelled) lines.push('Validation was cancelled; checks not yet started are omitted.');
  return lines.join('\n');
}

function aggregate(checks: readonly ValidationCheckResult[]): ValidationCheckState {
  if (!checks.length || checks.every((check) => check.state === 'unavailable')) return 'unavailable';
  if (checks.some((check) => check.state === 'fail')) return 'fail';
  if (checks.some((check) => check.state === 'cancelled')) return 'cancelled';
  if (checks.every((check) => check.state === 'pass')) return 'pass';
  return 'skipped';
}

function emptyReport(changedFiles: readonly string[], issues: readonly ValidationIssue[], checks: readonly ValidationCheckResult[], cancelled: boolean): ValidationReport {
  return { changedFiles, compile: 'cancelled', lint: 'cancelled', architecture: 'warning', architectureViolationCount: 0, tests: 'cancelled', affectedSymbols: 0, affectedCallers: [], affectedImplementations: [], affectedFiles: [...changedFiles], requiredTests: [], riskLevel: 'low', checks, issues, cancelled };
}

async function readSnapshot(indexPath: string): Promise<IndexSnapshot | undefined> {
  try { return deserializeIndex(await fs.readFile(indexPath, 'utf8')); } catch { return undefined; }
}
async function existingChangedFiles(root: string, files: readonly string[]): Promise<string[]> {
  const existing: string[] = [];
  for (const file of files) try { await fs.access(path.resolve(root, file)); existing.push(file); } catch { /* deleted paths remain in impact analysis but are not passed to linters */ }
  return existing;
}
