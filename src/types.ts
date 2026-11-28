/** Stable domain contracts. These types have no VS Code dependency. */

export type LanguageId = string;
export type SymbolKind = 'class' | 'record' | 'struct' | 'interface' | 'enum' | 'function' | 'method' | 'constructor' | 'property' | 'field' | 'constant' | 'variable' | 'type' | 'namespace' | 'module' | 'unknown';
export type AccessModifier = 'public' | 'internal' | 'protected' | 'private' | 'protected internal' | 'private protected';
export type ReferenceKind = 'definition' | 'read' | 'write' | 'call' | 'type' | 'import' | 'export' | 'unknown';
export type IntentType = 'understand_project' | 'plan_feature' | 'implement_feature' | 'diagnose_bug' | 'refactor' | 'write_tests' | 'review_change' | 'general_question';

export interface SourceLocation {
  readonly path: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface FileRecord {
  /** Normalized workspace-relative path retained for existing domain consumers. */
  readonly path: string;
  readonly absolutePath: string;
  readonly workspaceRelativePath: string;
  readonly fileName: string;
  readonly extension: string;
  readonly languageId: LanguageId;
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly lastModifiedAt: string;
  readonly indexedAt: string;
  readonly isGenerated: boolean;
  readonly gitStatus?: GitFileStatus;
}

export type GitFileStatus = 'untracked' | 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'conflicted' | 'ignored' | 'clean';

export interface FileChangeEvent {
  readonly type: 'create' | 'change' | 'delete' | 'rename';
  /** Current path for create/change/delete; destination path for rename. */
  readonly path: string;
  readonly absolutePath: string;
  readonly oldPath?: string;
  readonly oldAbsolutePath?: string;
}

export interface SymbolRecord {
  readonly id: string;
  readonly filePath: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: SymbolKind;
  readonly languageId: LanguageId;
  readonly location: SourceLocation;
  readonly containerId?: string;
  readonly signature?: string;
  readonly exported: boolean;
  readonly documentationSummary?: string;
  readonly decorators: readonly string[];
  /** Resolved symbol IDs or unresolved target names collected from relationships. */
  readonly dependencies: readonly string[];
  readonly testRelationships: readonly string[];
  readonly accessModifier?: AccessModifier;
  readonly isAsync?: boolean;
  readonly isExtensionMethod?: boolean;
  readonly isPartial?: boolean;
}

export interface ReferenceRecord {
  readonly id: string;
  readonly targetName: string;
  readonly sourcePath: string;
  readonly location: SourceLocation;
  readonly kind: ReferenceKind;
  readonly resolvedSymbolId?: string;
}

export interface ImportRecord {
  readonly sourcePath: string;
  readonly specifier: string;
  readonly importedNames: readonly string[];
  readonly bindings?: readonly ImportBinding[];
  readonly isTypeOnly: boolean;
  readonly location: SourceLocation;
  readonly resolvedPath?: string;
  readonly form?: 'esmodule' | 'commonjs' | 'dynamic' | 're-export' | 'using';
}

export interface ImportBinding {
  readonly importedName: string;
  readonly localName: string;
}

export interface ExportRecord {
  readonly sourcePath: string;
  readonly exportedName: string;
  readonly localName?: string;
  readonly isDefault: boolean;
  readonly location: SourceLocation;
}

export interface DependencyEdge {
  readonly fromPath: string;
  readonly toPath: string;
  readonly kind: 'import' | 're-export' | 'dynamic-import' | 'commonjs' | 'namespace' | 'project' | 'package' | 'build' | 'unknown';
  readonly symbolNames: readonly string[];
}

export interface CallEdge {
  readonly callerSymbolId: string;
  readonly calleeSymbolId?: string;
  readonly calleeName: string;
  readonly location: SourceLocation;
  readonly isResolved: boolean;
}

export interface ArchitectureRule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly source: 'configuration' | 'convention' | 'inferred';
  readonly evidence: readonly EvidenceReference[];
}

export interface TestRecord {
  readonly path: string;
  readonly framework?: string;
  readonly testName: string;
  readonly targetSymbolIds: readonly string[];
  readonly location: SourceLocation;
}

export interface DocumentationRecord {
  readonly path: string;
  readonly title?: string;
  readonly section?: string;
  readonly summary?: string;
  readonly location: SourceLocation;
}

export interface GitHistoryRecord {
  readonly commitHash: string;
  readonly committedAt: string;
  readonly authorName?: string;
  readonly subject: string;
  readonly changedPaths: readonly string[];
}

export interface RetrievalQuery {
  readonly text: string;
  readonly intent?: IntentType;
  readonly symbols?: readonly string[];
  readonly paths?: readonly string[];
  readonly languageIds?: readonly LanguageId[];
  readonly limit?: number;
}

export interface EvidenceReference {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly symbolId?: string;
  readonly evidenceType: 'source' | 'test' | 'documentation' | 'architecture' | 'history' | 'dependency';
}

export interface RetrievalCandidate {
  readonly id: string;
  readonly content: string;
  readonly evidence: readonly EvidenceReference[];
  readonly relevanceScore: number;
  readonly sourceKind: EvidenceReference['evidenceType'];
  readonly tokenEstimate: number;
}

export interface RetrievalResult {
  readonly results: readonly RetrievalCandidate[];
  readonly summary: string;
  readonly nextBestActions: readonly string[];
}

export interface TokenBudget {
  readonly maxTokens: number;
  readonly reservedTokens: number;
  readonly maxCandidates?: number;
}

export interface ContextPack {
  readonly intent: IntentType;
  readonly query: string;
  readonly task: string;
  readonly architectureSummary: string;
  readonly reusableComponents: readonly string[];
  readonly relevantSymbols: readonly string[];
  readonly constraints: readonly string[];
  readonly relevantTests: readonly string[];
  readonly planOrDiagnosis: readonly string[];
  readonly nextBestActions: readonly string[];
  readonly content: string;
  readonly evidence: readonly EvidenceReference[];
  readonly includedCandidateIds: readonly string[];
  readonly estimatedTokens: number;
  readonly budget: TokenBudget;
  readonly truncated: boolean;
}

export type McpToolName =
  | 'search_code' | 'get_symbol_graph' | 'get_architecture_rules'
  | 'find_reusable_components' | 'find_similar_implementations' | 'find_test_evidence'
  | 'understand_project' | 'plan_feature' | 'diagnose_bug' | 'get_change_impact';

export interface McpToolRequest {
  readonly tool: McpToolName;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface McpToolResponse {
  readonly summary: string;
  readonly evidence: readonly EvidenceReference[];
  readonly constraints: readonly string[];
  readonly nextBestActions: readonly string[];
  readonly data: Readonly<Record<string, unknown>>;
}

export type IndexStatus =
  | { readonly state: 'not-initialized'; readonly indexedFiles: 0 }
  | { readonly state: 'ready'; readonly indexedFiles: number; readonly lastUpdatedAt?: string }
  | { readonly state: 'indexing'; readonly indexedFiles: number; readonly totalFiles?: number }
  | { readonly state: 'error'; readonly indexedFiles: number; readonly errorCode: string };

export type ConsentState = 'unknown' | 'workspace' | 'global' | 'declined';

export interface FileAnalysis {
  readonly file: FileRecord;
  readonly symbols: readonly SymbolRecord[];
  readonly references: readonly ReferenceRecord[];
  readonly imports: readonly ImportRecord[];
  readonly exports: readonly ExportRecord[];
  readonly dependencyEdges: readonly DependencyEdge[];
  readonly callEdges: readonly CallEdge[];
  readonly relationships: readonly SymbolRelationship[];
  readonly diagnostics: readonly AnalysisDiagnostic[];
}

export type SymbolRelationshipKind = 'imports' | 're-exports' | 'namespace-dependency' | 'type-reference' | 'extends' | 'implements' | 'calls' | 'property-access' | 'exports' | 'test-relationship';

export interface SymbolRelationship {
  readonly kind: SymbolRelationshipKind;
  readonly fromSymbolId?: string;
  readonly toSymbolId?: string;
  readonly targetName: string;
  readonly targetPath?: string;
  readonly location: SourceLocation;
}

export type GraphRelationshipKind = SymbolRelationshipKind | 'test-relationship';
export type GraphTraversalDirection = 'callers' | 'callees' | 'both' | 'dependencies' | 'dependents';
export type ImpactRisk = 'low' | 'medium' | 'high';
export type ValidationCheckState = 'pass' | 'fail' | 'unavailable' | 'skipped' | 'cancelled';
export interface ValidationCheckResult {
  readonly name: string;
  readonly state: ValidationCheckState;
  readonly command?: string;
  readonly durationMs?: number;
  readonly details?: string;
  readonly issues?: readonly ValidationIssue[];
}
export interface ValidationIssue {
  readonly description: string;
  readonly file?: string;
  readonly line?: number;
  readonly severity: 'error' | 'warning' | 'info';
  readonly recommendedAction: string;
}
export interface ValidationReport {
  readonly changedFiles: readonly string[];
  readonly compile: ValidationCheckState;
  readonly lint: ValidationCheckState;
  readonly architecture: 'pass' | 'warning' | 'fail';
  readonly architectureViolationCount: number;
  readonly tests: ValidationCheckState;
  readonly affectedSymbols: number;
  readonly affectedCallers: readonly string[];
  readonly affectedImplementations: readonly string[];
  readonly affectedFiles: readonly string[];
  readonly requiredTests: readonly string[];
  readonly riskLevel: ImpactRisk;
  readonly checks: readonly ValidationCheckResult[];
  readonly issues: readonly ValidationIssue[];
  readonly cancelled: boolean;
}
export interface IntentUsageMetrics {
  readonly requests: number;
  readonly measuredRequests: number;
  readonly baselineTokens: number;
  readonly optimizedTokens: number;
  readonly tokensSaved: number;
  readonly savingsPercentTotal: number;
  readonly comparableRequests: number;
  readonly comparableBaselineTokens: number;
  readonly comparableOptimizedTokens: number;
  readonly comparableTokensSaved: number;
}
export interface LocalMetricsSnapshot {
  readonly schemaVersion: 2;
  readonly updatedAt: string;
  readonly requestsByIntent: Readonly<Record<IntentType, IntentUsageMetrics>>;
  readonly toolCalls: number;
  readonly toolResultTokens: number;
  readonly returnedTokensMeasured: boolean;
  readonly measuredResponseCount?: number;
  readonly mcpResponseCount: number;
  readonly mcpResponseDurationMs: number;
  readonly toolCallsByName: Readonly<Record<string, number>>;
  readonly toolExecutions: readonly McpExecutionMetric[];
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly indexingRuns: number;
  readonly indexingDurationMs: number;
  readonly indexSizeBytes: number;
  readonly retrievalCount: number;
  readonly retrievalLatencyMs: number;
  readonly acceptedSuggestions: number;
  readonly rejectedSuggestions: number;
  readonly userEditsAfterSuggestion: number;
  readonly compileSuccesses: number;
  readonly compileFailures: number;
  readonly testSuccesses: number;
  readonly testFailures: number;
  readonly architectureViolations: number;
}
export interface McpExecutionMetric {
  /** Unique opaque identifier for one tool execution; absent only in legacy records. */
  readonly executionId?: string;
  /** Hashed JSON-RPC request identifier; kept separate from execution identity. */
  readonly protocolRequestId?: string;
  /** Opaque identity for the MCP server process/session that accepted the call. */
  readonly serverSessionId?: string;
  /** Legacy protocol request identifier field. New records contain only its hash. */
  readonly requestId: string;
  readonly toolName: McpToolName | 'unknown';
  readonly status?: 'running' | 'success' | 'failed' | 'cancelled' | 'unknown';
  readonly workspaceId?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly responseBytes?: number;
  readonly estimatedTokens?: number;
  readonly estimator?: string;
  readonly resultCount?: number;
  readonly indexRevision?: string;
  readonly truncated?: boolean;
}
// Re-export benchmark comparison so the UI can reference it from one import path.
// The full types live in src/benchmark/benchmark-store.ts.
export type { BenchmarkComparison } from './benchmark/benchmark-store';

export interface TokenSavingsReport {
  readonly generatedAt: string;
  readonly lastUpdatedAt: string;
  readonly error?: string;
  readonly totalRequests: number;
  readonly averageBaselineTokens?: number;
  readonly averageOptimizedTokens?: number;
  readonly totalTokensSaved?: number;
  readonly averageSavingsPercent?: number;
  readonly savingsByIntent: Readonly<Record<IntentType, {
    readonly requests: number;
    readonly measuredRequests: number;
    readonly baselineTokens?: number;
    readonly optimizedTokens?: number;
    readonly tokensSaved?: number;
    readonly savingsPercent?: number;
  }>>;
  readonly toolCalls: number;
  readonly toolResultTokens: number;
  readonly toolCallsByName: Readonly<Record<string, number>>;
  readonly measuredBaselineRequests: number;
  readonly estimatedReturnedTokens?: number;
  readonly measuredResponses?: number;
  readonly averageResponseDurationMs?: number;
  readonly measuredDurationCount: number;
  readonly durationCoverageTotal: number;
  readonly recentExecutions: readonly McpExecutionMetric[];
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly cacheHitRate: number;
  readonly indexingRuns: number;
  readonly averageIndexingDurationMs: number;
  readonly indexSizeBytes: number;
  readonly retrievalCount: number;
  readonly averageRetrievalLatencyMs: number;
  readonly acceptedSuggestions: number;
  readonly rejectedSuggestions: number;
  readonly userEditsAfterSuggestion: number;
  readonly compileSuccesses: number;
  readonly compileFailures: number;
  readonly testSuccesses: number;
  readonly testFailures: number;
  readonly architectureViolations: number;
}
export interface GraphTraversalOptions { readonly direction?: GraphTraversalDirection; readonly maxDepth?: number; readonly kinds?: readonly GraphRelationshipKind[]; }
export interface GraphTraversalResult { readonly symbol: SymbolRecord; readonly depth: number; readonly relationship: GraphRelationshipKind; }
export interface FileGraphTraversalResult { readonly filePath: string; readonly depth: number; }
export interface ImpactAnalysisResult {
  readonly target: string;
  readonly affectedSymbols: readonly SymbolRecord[];
  readonly affectedFiles: readonly string[];
  readonly riskLevel: ImpactRisk;
  readonly likelyBreakingChanges: readonly string[];
  readonly requiredTestAreas: readonly string[];
}
export type ArchitectureRuleKind = 'forbidden-imports' | 'required-imports' | 'layer-boundaries' | 'naming-conventions' | 'required-symbols' | 'forbidden-dependencies';
export interface ArchitectureRuleDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: ArchitectureRuleKind;
  readonly severity: 'info' | 'warning' | 'error';
  readonly enabled: boolean;
  readonly fromPattern?: string;
  readonly toPattern?: string;
  readonly pattern?: string;
  readonly requiredPattern?: string;
  readonly sourceLayer?: string;
  readonly targetLayer?: string;
  readonly symbolKind?: SymbolKind;
}
export interface ArchitectureRuleViolation {
  readonly ruleId: string;
  readonly ruleName: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly path: string;
  readonly location?: SourceLocation;
}

export interface AnalysisDiagnostic {
  readonly code: number;
  readonly message: string;
  readonly severity: 'error' | 'warning' | 'suggestion' | 'message';
  readonly location?: SourceLocation;
}
