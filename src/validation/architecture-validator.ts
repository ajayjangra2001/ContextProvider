import * as path from 'node:path';
import { ArchitectureRules } from '../analysis/architecture-rules';
import { CallGraph } from '../analysis/call-graph';
import { DependencyGraph } from '../analysis/dependency-graph';
import type { ArchitectureRuleViolation, ImpactRisk, ValidationIssue } from '../types';
import type { IndexSnapshot } from '../indexing/index-serializer';
import { normalizePath } from '../utils/paths';

export interface ArchitectureValidationResult {
  readonly state: 'pass' | 'warning' | 'fail';
  readonly affectedSymbols: readonly string[];
  readonly affectedCallers: readonly string[];
  readonly affectedImplementations: readonly string[];
  readonly affectedFiles: readonly string[];
  readonly requiredTests: readonly string[];
  readonly riskLevel: ImpactRisk;
  readonly issues: readonly ValidationIssue[];
}

/** Applies configured architecture rules and traverses the existing call/dependency graphs. */
export async function validateArchitecture(workspaceRoot: string, snapshot: IndexSnapshot | undefined, changedFiles: readonly string[]): Promise<ArchitectureValidationResult> {
  if (!snapshot) return {
    state: 'warning', affectedSymbols: [], affectedCallers: [], affectedImplementations: [], affectedFiles: [...changedFiles], requiredTests: [], riskLevel: 'low',
    issues: [{ description: 'The local index is unavailable, so graph impact and architecture rules could not be evaluated.', severity: 'warning', recommendedAction: 'Build or rebuild the local index, then validate again.' }]
  };
  const files = Object.values(snapshot.files);
  const symbols = Object.values(snapshot.symbols);
  const changed = new Set(changedFiles.map(normalizePath));
  const dependencyGraph = DependencyGraph.fromIndex({ edges: Object.values(snapshot.dependencyEdges), imports: Object.values(snapshot.imports), symbols, references: Object.values(snapshot.references), files });
  const callGraph = CallGraph.fromIndex({ symbols, references: Object.values(snapshot.references), callEdges: Object.values(snapshot.callEdges), testRecords: Object.values(snapshot.testRecords) });
  const directSymbols = symbols.filter((symbol) => changed.has(normalizePath(symbol.filePath)));
  const affectedSymbols = new Map(directSymbols.map((symbol) => [symbol.id, symbol]));
  const affectedCallers = new Set<string>();
  const affectedImplementations = new Set<string>();
  const requiredTests = new Set<string>();
  const testRecords = Object.values(snapshot.testRecords);
  let risk: ImpactRisk = 'low';
  for (const symbol of directSymbols) {
    const impact = callGraph.analyzeImpact(symbol.id);
    if (impact.riskLevel === 'high' || (impact.riskLevel === 'medium' && risk === 'low')) risk = impact.riskLevel;
    for (const item of impact.affectedSymbols) { affectedSymbols.set(item.id, item); affectedCallers.add(item.qualifiedName); }
    const aliases = new Set([symbol.id, symbol.name, symbol.qualifiedName]);
    const implementations = [
      ...callGraph.getImplementations(symbol.id),
      ...symbols.filter((candidate) => candidate.id !== symbol.id && candidate.dependencies.some((dependency) => aliases.has(dependency)))
    ];
    for (const implementation of implementations) { affectedSymbols.set(implementation.id, implementation); affectedImplementations.add(implementation.qualifiedName); }
    for (const test of testRecords.filter((item) => item.targetSymbolIds.includes(symbol.id))) requiredTests.add(`${test.path}${test.location.startLine ? `:${test.location.startLine}` : ''} (${test.testName})`);
    if (!testRecords.some((test) => test.targetSymbolIds.includes(symbol.id))) requiredTests.add(`Add or update tests for ${symbol.qualifiedName}.`);
  }
  const affectedFiles = new Set(changedFiles.map(normalizePath));
  for (const file of changedFiles) for (const impacted of dependencyGraph.traverse(file, 'dependents', 5)) affectedFiles.add(impacted.filePath);
  for (const symbol of affectedSymbols.values()) affectedFiles.add(normalizePath(symbol.filePath));
  if (affectedSymbols.size >= 8 && risk !== 'high') risk = 'medium';
  if (affectedSymbols.size >= 20) risk = 'high';

  const issues: ValidationIssue[] = [];
  try {
    const rules = new ArchitectureRules();
    await rules.load(workspaceRoot, path.join(workspaceRoot, '.contextprovider', 'rules.json'));
    const violations = rules.evaluate({
      files,
      imports: Object.values(snapshot.imports),
      dependencyEdges: Object.values(snapshot.dependencyEdges),
      symbols
    }).filter((violation) => changed.has(normalizePath(violation.path)));
    issues.push(...violations.map(toValidationIssue));
  } catch {
    issues.push({ description: 'Architecture rules could not be loaded or evaluated.', severity: 'error', recommendedAction: 'Correct .contextprovider/rules.json and validate again.' });
  }

  const state = issues.some((issue) => issue.severity === 'error') ? 'fail' : issues.some((issue) => issue.severity === 'warning') ? 'warning' : 'pass';
  return {
    state, affectedSymbols: [...affectedSymbols.keys()].sort(), affectedCallers: [...affectedCallers].sort(),
    affectedImplementations: [...affectedImplementations].sort(), affectedFiles: [...affectedFiles].sort(),
    requiredTests: [...requiredTests].sort(), riskLevel: risk, issues
  };
}

function toValidationIssue(violation: ArchitectureRuleViolation): ValidationIssue {
  return {
    description: `${violation.ruleName}: ${violation.message}`,
    file: violation.path,
    ...(violation.location ? { line: violation.location.startLine } : {}),
    severity: violation.severity,
    recommendedAction: 'Adjust the dependency or update the project rule if this boundary is intentional.'
  };
}
