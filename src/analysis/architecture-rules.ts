import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { minimatch } from 'minimatch';
import { z } from 'zod';
import type { ArchitectureRuleDefinition, ArchitectureRuleViolation, DependencyEdge, FileRecord, ImportRecord, SymbolRecord } from '../types';
import { IndexingError } from '../utils/errors';
import { normalizePath } from '../utils/paths';

const ruleSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), description: z.string(),
  kind: z.enum(['forbidden-imports', 'required-imports', 'layer-boundaries', 'naming-conventions', 'required-symbols', 'forbidden-dependencies']),
  severity: z.enum(['info', 'warning', 'error']), enabled: z.boolean().default(true),
  fromPattern: z.string().optional(), toPattern: z.string().optional(), pattern: z.string().optional(), requiredPattern: z.string().optional(),
  sourceLayer: z.string().optional(), targetLayer: z.string().optional(),
  symbolKind: z.enum(['class', 'record', 'struct', 'interface', 'enum', 'function', 'method', 'constructor', 'property', 'field', 'constant', 'variable', 'type', 'namespace', 'module', 'unknown']).optional()
}).strict();
const rulesSchema = z.object({ version: z.literal(1), rules: z.array(ruleSchema) }).strict();
export const ARCHITECTURE_RULE_FILE = '.contextprovider/rules.json';
export type ArchitectureRulesFile = z.infer<typeof rulesSchema>;

/** Generic guidance is opt-in because repositories may use different layer conventions. */
export const BUILT_IN_ARCHITECTURE_RULES: readonly ArchitectureRuleDefinition[] = [
  { id: 'generic.ui-no-infrastructure', name: 'UI avoids infrastructure imports', description: 'UI code should not import database or infrastructure modules directly.', kind: 'layer-boundaries', severity: 'warning', enabled: false, sourceLayer: 'ui', targetLayer: 'infrastructure|database|db' },
  { id: 'generic.controller-thin', name: 'Controllers stay thin', description: 'Controllers should delegate business logic to domain or service layers.', kind: 'naming-conventions', severity: 'info', enabled: false, pattern: '.*Controller$', requiredPattern: '^$', symbolKind: 'class' },
  { id: 'generic.domain-independent', name: 'Domain avoids UI and infrastructure', description: 'Domain logic should not depend on UI or infrastructure layers.', kind: 'layer-boundaries', severity: 'warning', enabled: false, sourceLayer: 'domain', targetLayer: 'ui|infrastructure|database|db' },
  { id: 'generic.prefer-interfaces', name: 'Prefer interfaces for abstractions', description: 'Where a project follows this pattern, consumers should depend on interfaces.', kind: 'required-symbols', severity: 'info', enabled: false, pattern: '.*Service.*', requiredPattern: 'I.*Service.*' }
];

export interface ArchitectureRuleContext {
  readonly files?: readonly FileRecord[];
  readonly imports?: readonly ImportRecord[];
  readonly dependencyEdges?: readonly DependencyEdge[];
  readonly symbols?: readonly SymbolRecord[];
}
export interface ArchitectureRulesOptions { readonly includeBuiltIns?: boolean; readonly rulePath?: string; }

export class ArchitectureRules {
  private rules: readonly ArchitectureRuleDefinition[];
  public constructor(rules: readonly ArchitectureRuleDefinition[] = [], options: ArchitectureRulesOptions = {}) {
    this.rules = [...(options.includeBuiltIns === false ? [] : BUILT_IN_ARCHITECTURE_RULES), ...rules];
  }

  public getRules(): readonly ArchitectureRuleDefinition[] { return [...this.rules].sort((a, b) => a.id.localeCompare(b.id)); }

  public async load(workspaceRoot: string, rulePath = path.join(workspaceRoot, ARCHITECTURE_RULE_FILE)): Promise<readonly ArchitectureRuleDefinition[]> {
    let text: string;
    try { text = await fs.readFile(rulePath, 'utf8'); }
    catch (error) {
      if (isMissing(error)) return this.getRules();
      throw new IndexingError(`Cannot read architecture rules at ${rulePath}.`, { cause: error });
    }
    let value: unknown;
    try { value = JSON.parse(text) as unknown; }
    catch (cause) { throw new IndexingError(`Architecture rules file is invalid JSON: ${rulePath}`, { cause }); }
    const parsed = rulesSchema.safeParse(value);
    if (!parsed.success) throw new IndexingError(`Architecture rules schema is invalid: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`);
    this.rules = [...this.rules.filter((rule) => rule.id.startsWith('generic.')), ...parsed.data.rules];
    return this.getRules();
  }

  public evaluate(context: ArchitectureRuleContext): readonly ArchitectureRuleViolation[] {
    const violations: ArchitectureRuleViolation[] = [];
    const imports = context.imports ?? [];
    const edges = context.dependencyEdges ?? [];
    const symbols = context.symbols ?? [];
    for (const rule of this.rules.filter((item) => item.enabled).sort((a, b) => a.id.localeCompare(b.id))) {
      if (rule.kind === 'forbidden-imports' || rule.kind === 'forbidden-dependencies') {
        for (const edge of edges) if (matchesFrom(edge.fromPath, rule.fromPattern) && matchesTo(edge.toPath, rule.toPattern ?? rule.pattern)) violations.push(makeViolation(rule, `Forbidden dependency from ${edge.fromPath} to ${edge.toPath}.`, edge.fromPath));
        for (const item of imports) if (matchesFrom(item.sourcePath, rule.fromPattern) && matchesTo(item.specifier, rule.toPattern ?? rule.pattern)) violations.push(makeViolation(rule, `Forbidden import “${item.specifier}”.`, item.sourcePath, item.location));
      } else if (rule.kind === 'required-imports') {
        const sources = new Set([...imports.map((item) => item.sourcePath), ...(context.files ?? []).map((file) => file.path)]);
        for (const source of sources) {
          if (!matchesFrom(source, rule.fromPattern ?? rule.pattern)) continue;
          if (!imports.some((item) => normalizePath(item.sourcePath) === normalizePath(source) && matchesTo(item.specifier, rule.requiredPattern ?? rule.toPattern))) violations.push(makeViolation(rule, `Required import pattern “${rule.requiredPattern ?? rule.toPattern ?? ''}” is missing.`, source));
        }
      } else if (rule.kind === 'layer-boundaries') {
        for (const edge of edges) if (hasLayer(edge.fromPath, rule.sourceLayer) && hasLayer(edge.toPath, rule.targetLayer)) violations.push(makeViolation(rule, `Layer ${rule.sourceLayer} depends on forbidden layer ${rule.targetLayer}.`, edge.fromPath));
      } else if (rule.kind === 'naming-conventions') {
        for (const symbol of symbols.filter((item) => (!rule.symbolKind || item.kind === rule.symbolKind) && matchesFrom(item.filePath, rule.fromPattern))) {
          if ((!rule.pattern || matchesRegex(rule.pattern, symbol.name)) && !matchesRegex(rule.requiredPattern, symbol.name)) violations.push(makeViolation(rule, `Symbol “${symbol.name}” does not match the required naming convention.`, symbol.filePath, symbol.location));
        }
      } else if (rule.kind === 'required-symbols') {
        const files = context.files ?? [];
        for (const file of files.filter((item) => matchesFrom(item.path, rule.pattern))) {
          const hasRequired = symbols.some((symbol) => normalizePath(symbol.filePath) === normalizePath(file.path) && (!rule.symbolKind || symbol.kind === rule.symbolKind) && matchesRegex(rule.requiredPattern, symbol.name));
          if (!hasRequired) violations.push(makeViolation(rule, `Required symbol “${rule.requiredPattern ?? ''}” is missing.`, file.path));
        }
      }
    }
    return violations.sort((a, b) => a.path.localeCompare(b.path) || a.ruleId.localeCompare(b.ruleId) || (a.location?.startLine ?? 0) - (b.location?.startLine ?? 0));
  }
}

export async function loadArchitectureRules(workspaceRoot: string, options: ArchitectureRulesOptions = {}): Promise<ArchitectureRules> {
  const rules = new ArchitectureRules([], options);
  await rules.load(workspaceRoot, options.rulePath);
  return rules;
}

function matchesFrom(value: string, pattern: string | undefined): boolean { return !pattern || minimatch(normalizePath(value), normalizePath(pattern), { dot: true, matchBase: true }); }
function matchesTo(value: string, pattern: string | undefined): boolean { return Boolean(pattern) && minimatch(normalizePath(value), normalizePath(pattern!), { dot: true, matchBase: true }); }
function hasLayer(value: string, layer: string | undefined): boolean { return Boolean(layer) && normalizePath(value).split('/').some((part) => layer!.split('|').includes(part.toLowerCase())); }
function matchesRegex(pattern: string | undefined, value: string): boolean { if (!pattern) return false; try { return new RegExp(pattern).test(value); } catch { return false; } }
function makeViolation(rule: ArchitectureRuleDefinition, message: string, filePath: string, location?: ArchitectureRuleViolation['location']): ArchitectureRuleViolation { return { ruleId: rule.id, ruleName: rule.name, severity: rule.severity, message, path: filePath, ...(location ? { location } : {}) }; }
function isMissing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'; }
