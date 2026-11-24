import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ArchitectureRule, ArchitectureRuleDefinition, CallEdge, DependencyEdge, IndexStatus, EvidenceReference, IntentType, McpToolName, SymbolRecord } from '../types';
import { JsonIndexStore } from '../indexing/index-store';
import { loadArchitectureRules, ARCHITECTURE_RULE_FILE, BUILT_IN_ARCHITECTURE_RULES } from '../analysis/architecture-rules';
import { Logger } from '../utils/logger';
import { createDefaultMcpToolRegistry } from './mcp-tool-registry';
import { McpServer, type McpServerOptions } from './mcp-server';
import type { McpToolBackend } from './tool-handlers/types';
import type { McpResponseEnvelope, SearchCodeInput, GetSymbolGraphInput, GetArchitectureRulesInput, FindReusableComponentsInput, FindSimilarImplementationsInput, FindTestEvidenceInput, UnderstandProjectInput } from './tool-schemas';
import { emptyIndex, deserializeIndex, MAX_INDEX_SERIALIZED_BYTES, type IndexSnapshot } from '../indexing/index-serializer';
import { LocalMetricsStore } from '../telemetry/local-metrics-store';
import { MAX_GRAPH_DEPTH, MAX_RETRIEVAL_RESULTS, MCP_SERVER_VERSION } from '../constants';
import { matchesWorkspacePath, normalizePath } from '../utils/paths';
import { buildProjectArchitectureResponse } from './project-architecture';
import { resultCount, RESPONSE_TOKEN_ESTIMATOR } from './response-budget';
import { hashContent } from '../utils/hash';
import type { McpExecutionMetric } from '../types';
import { buildSearchCodeResponse } from './search-code-results';
import { writeLatestContextPreview } from './latest-context-preview';
import { writeLatestToolResponsePreview } from './latest-tool-response-preview';

/** Starts the built-in local-only stdio server. No environment-selected code modules are loaded. */
export async function startMcpServerProcess(environment: NodeJS.ProcessEnv = process.env): Promise<McpServer> {
  const options = createMcpServerOptions(environment);
  const server = new McpServer(options);
  server.start(process.stdin, process.stdout);
  process.stdin.resume();
  return server;
}

export function createMcpServerOptions(environment: NodeJS.ProcessEnv): McpServerOptions {
  const indexPath = environment.CONTEXTPROVIDER_INDEX_PATH;
  const consentPath = environment.CONTEXTPROVIDER_CONSENT_PATH;
  const completionPath = environment.CONTEXTPROVIDER_INDEX_COMPLETE_PATH;
  const metricsPath = environment.CONTEXTPROVIDER_METRICS_PATH;
  const metrics = metricsPath ? new LocalMetricsStore(metricsPath) : undefined;
  const logger = new Logger({ appendLine: (line) => process.stderr.write(`${line}\n`) });
  let cachedIndex: IndexSnapshot | undefined;
  let cachedIndexSignature: string | undefined;
  let failedIndexSignature: string | undefined;
  let currentIndexRevision: string | undefined;
  const telemetryEnabled = async (): Promise<boolean> => {
    const preferencePath = environment.CONTEXTPROVIDER_TELEMETRY_ENABLED_PATH;
    if (preferencePath) {
      try { return (JSON.parse(await fs.readFile(preferencePath, 'utf8')) as { enabled?: unknown }).enabled !== false; }
      catch { /* use the launch-time setting when no preference file is available */ }
    }
    return environment.CONTEXTPROVIDER_TELEMETRY_ENABLED !== 'false';
  };
  const readIndex = async (): Promise<IndexSnapshot> => {
    if (!indexPath) return emptyIndex();
    try {
      const stat = await fs.stat(indexPath);
      if (stat.size > MAX_INDEX_SERIALIZED_BYTES) throw new Error('Index exceeds the supported size limit.');
      const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (cachedIndex && cachedIndexSignature === signature) {
        currentIndexRevision = cachedIndex.metadata.updatedAt ?? signature;
        return cachedIndex;
      }
      const loaded = deserializeIndex(await fs.readFile(indexPath, 'utf8'));
      cachedIndex = loaded;
      cachedIndexSignature = signature;
      currentIndexRevision = loaded.metadata.updatedAt ?? signature;
      failedIndexSignature = undefined;
      return loaded;
    } catch (error) {
      let signature = 'unavailable';
      try { const stat = await fs.stat(indexPath); signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; } catch { /* use the stable unavailable marker */ }
      if (failedIndexSignature !== signature) {
        logger.warn('mcp.index.read-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
        failedIndexSignature = signature;
      }
      if (signature !== 'unavailable') {
        cachedIndex = emptyIndex();
        cachedIndexSignature = signature;
      }
      return cachedIndex ?? emptyIndex();
    }
  };
  const backend: McpToolBackend = {
    searchCode: async (input: SearchCodeInput, signal) => buildSearchCodeResponse(await readIndex(), input, environment.CONTEXTPROVIDER_WORKSPACE, signal),
    getSymbolGraph: async (input: GetSymbolGraphInput) => buildSymbolGraphResponse(await readIndex(), input),
    getArchitectureRules: async (input: GetArchitectureRulesInput) => {
      const workspaceRoot = environment.CONTEXTPROVIDER_WORKSPACE;
      if (!workspaceRoot) return resultEnvelope('No workspace is available for architecture rules.', [], { rules: [], includeDisabled: input.includeDisabled });
      return buildArchitectureRulesResponse((await loadArchitectureRules(workspaceRoot)).getRules(), input.includeDisabled);
    },
    findReusableComponents: async (input: FindReusableComponentsInput) => findSymbols(await readIndex(), input.query, input.limit, input.languageIds),
    findSimilarImplementations: async (input: FindSimilarImplementationsInput) => {
      const snapshot = await readIndex(); const source = input.symbolId ? snapshot.symbols[input.symbolId] : undefined;
      return findSymbols(snapshot, input.query ?? source?.name ?? '', input.limit);
    },
    findTestEvidence: async (input: FindTestEvidenceInput) => {
      const tests = Object.values((await readIndex()).testRecords).filter((t) => (!input.symbolId || t.targetSymbolIds.includes(input.symbolId)) && (!input.filePath || matchesWorkspacePath(t.path, input.filePath)) && (!input.query || termsOf(input.query).some((term) => t.testName.toLowerCase().includes(term)))).slice(0, input.limit);
      return resultEnvelope(`${tests.length} matching test records.`, tests.map((t) => ({ path: t.path, startLine: t.location.startLine, endLine: t.location.endLine, evidenceType: 'test' })), { tests });
    },
    understandProject: async (input: UnderstandProjectInput, signal) => {
      const root = environment.CONTEXTPROVIDER_WORKSPACE;
      return root
        ? buildProjectArchitectureResponse(await readIndex(), root, input, signal)
        : resultEnvelope('Project architecture is unavailable without an open workspace.', [], {
          topic: input.topic,
          architectureBrief: { documentationDescribed: [], codeObserved: {}, unknowns: ['No workspace root is configured.'] },
          truncated: false,
          followUpOptions: ['Open a workspace and rebuild the index.']
        });
    }
  };
  return {
    registry: createDefaultMcpToolRegistry(backend),
    hasConsent: async () => {
      if (!consentPath) return false;
      try { return (JSON.parse(await fs.readFile(consentPath, 'utf8')) as { enabled?: unknown }).enabled === true; }
      catch { return false; }
    },
    getIndexStatus: async (): Promise<IndexStatus> => {
      if (!indexPath) return { state: 'not-initialized', indexedFiles: 0 };
      const status = await new JsonIndexStore({ filePath: indexPath }).getStatus();
      if (status.state === 'not-initialized' && completionPath) {
        try { await fs.access(completionPath); return { state: 'ready', indexedFiles: 0 }; } catch { /* scan has not completed */ }
      }
      return status;
    },
    logger,
    serverName: 'contextprovider', serverVersion: MCP_SERVER_VERSION,
    getIndexRevision: () => currentIndexRevision,
    onToolStart: async (tool, requestId, startedAt, identity) => {
      if (!metrics || !(await telemetryEnabled())) return;
      const protocolRequestId = hashContent(String(requestId)).slice(0, 24);
      const metric: McpExecutionMetric = {
        requestId: protocolRequestId,
        protocolRequestId,
        executionId: identity.executionId,
        serverSessionId: identity.serverSessionId,
        toolName: toMcpToolName(tool) ?? 'unknown',
        status: 'running',
        workspaceId: workspaceIdentity(environment.CONTEXTPROVIDER_WORKSPACE),
        startedAt
      };
      await metrics.record({ type: 'execution-start', execution: metric, intent: intentForTool(tool) })
        .catch(() => logger.warn('mcp.metrics.start-write-failed'));
    },
    onToolResponse: async (tool, response, durationMs, execution) => {
      const safeToolName = toMcpToolName(tool);
      const revision = execution.indexRevision ?? currentIndexRevision;
      const protocolRequestId = hashContent(String(execution.requestId)).slice(0, 24);
      if (execution.status === 'success') {
        const previewMetric = {
          requestId: protocolRequestId,
          protocolRequestId,
          executionId: execution.executionId,
          serverSessionId: execution.serverSessionId,
          toolName: safeToolName ?? 'unknown',
          status: execution.status,
          workspaceId: workspaceIdentity(environment.CONTEXTPROVIDER_WORKSPACE),
          startedAt: execution.startedAt,
          completedAt: execution.completedAt,
          durationMs,
          responseBytes: execution.responseBytes,
          estimatedTokens: execution.estimatedTokens,
          estimator: RESPONSE_TOKEN_ESTIMATOR,
          resultCount: resultCount(response),
          ...(revision ? { indexRevision: revision } : {}),
          truncated: execution.truncated
        } satisfies McpExecutionMetric;
        const previewPath = environment.CONTEXTPROVIDER_LATEST_PACK_PATH;
        if (previewPath && typeof response.data.context === 'string') {
          await writeLatestContextPreview(previewPath, intentForTool(tool), response, previewMetric).catch(() => logger.warn('mcp.preview.write-failed'));
        }
        const responsePreviewPath = environment.CONTEXTPROVIDER_LATEST_RESPONSE_PATH;
        if (responsePreviewPath && safeToolName) {
          await writeLatestToolResponsePreview(responsePreviewPath, safeToolName, response, previewMetric)
            .catch(() => logger.warn('mcp.preview.write-failed'));
        }
      }
      const permissionDenied = execution.status === 'failed' && response.data.code === 'PERMISSION_DENIED';
      if (metrics && !permissionDenied && await telemetryEnabled()) {
        const metric: McpExecutionMetric = {
          requestId: protocolRequestId,
          protocolRequestId,
          executionId: execution.executionId,
          serverSessionId: execution.serverSessionId,
          toolName: safeToolName ?? 'unknown',
          status: execution.status,
          workspaceId: workspaceIdentity(environment.CONTEXTPROVIDER_WORKSPACE),
          startedAt: execution.startedAt,
          completedAt: execution.completedAt,
          durationMs,
          responseBytes: execution.responseBytes,
          estimatedTokens: execution.estimatedTokens,
          estimator: RESPONSE_TOKEN_ESTIMATOR,
          resultCount: resultCount(response),
          ...(revision ? { indexRevision: revision } : {}),
          truncated: execution.truncated
        };
        await metrics.record({ type: 'execution-complete', execution: metric, intent: intentForTool(tool) })
          .catch(() => logger.warn('mcp.metrics.write-failed'));
      }

    }
  };
}

function workspaceIdentity(workspace: string | undefined): string {
  return hashContent(normalizePath(workspace ? path.resolve(workspace) : 'unknown-workspace')).slice(0, 24);
}

function intentForTool(tool: string): IntentType {
  if (tool === 'understand_project') return 'understand_project';
  if (tool === 'plan_feature' || tool === 'find_reusable_components' || tool === 'find_similar_implementations' || tool === 'get_architecture_rules') return 'plan_feature';
  if (tool === 'diagnose_bug') return 'diagnose_bug';
  if (tool === 'get_change_impact' || tool === 'get_symbol_graph') return 'review_change';
  if (tool === 'find_test_evidence') return 'write_tests';
  return 'general_question';
}

const MCP_TOOL_NAMES = [
  'search_code', 'get_symbol_graph', 'get_architecture_rules', 'find_reusable_components', 'find_similar_implementations',
  'find_test_evidence', 'understand_project', 'plan_feature', 'diagnose_bug', 'get_change_impact'
] as const satisfies readonly McpToolName[];

function toMcpToolName(value: string): McpToolName | undefined {
  for (const name of MCP_TOOL_NAMES) if (name === value) return name;
  return undefined;
}

export function buildSymbolGraphResponse(snapshot: IndexSnapshot, input: GetSymbolGraphInput): McpResponseEnvelope {
  const requestedSymbol = input.symbolId ? snapshot.symbols[input.symbolId] : undefined;
  const file = input.filePath ?? requestedSymbol?.filePath;
  const normalizedFile = file ? normalizePath(file) : undefined;
  const roots: SymbolRecord[] = requestedSymbol ? [requestedSymbol] : [];
  if (!requestedSymbol && normalizedFile) {
    for (const symbol of tableValues(snapshot.symbols)) {
      if (normalizePath(symbol.filePath) === normalizedFile) roots.push(symbol);
      if (roots.length >= MAX_RETRIEVAL_RESULTS) break;
    }
  }
  const visitedSymbols = new Set(roots.map((symbol) => symbol.id));
  const selectedCalls = new Map<string, CallEdge>();
  const selectedDependencies = new Map<string, DependencyEdge>();
  const depthLimit = Math.min(input.depth, MAX_GRAPH_DEPTH);

  if (input.direction === 'callers' || input.direction === 'callees' || input.direction === 'both') {
    const outgoing = new Map<string, CallEdge[]>();
    const incoming = new Map<string, CallEdge[]>();
    for (const edge of tableValues(snapshot.callEdges, 200_000)) {
      appendEdge(outgoing, edge.callerSymbolId, edge);
      if (edge.calleeSymbolId) appendEdge(incoming, edge.calleeSymbolId, edge);
    }
    const queue = roots.map((symbol) => ({ id: symbol.id, depth: 0 }));
    for (let cursor = 0; cursor < queue.length && selectedCalls.size < MAX_RETRIEVAL_RESULTS; cursor += 1) {
      const current = queue[cursor]!;
      if (current.depth >= depthLimit) continue;
      const edges = [
        ...(input.direction !== 'callees' ? incoming.get(current.id) ?? [] : []),
        ...(input.direction !== 'callers' ? outgoing.get(current.id) ?? [] : [])
      ].sort(compareCallEdges);
      for (const edge of edges) {
        if (selectedCalls.size >= MAX_RETRIEVAL_RESULTS) break;
        selectedCalls.set(callEdgeKey(edge), edge);
        const nextId = edge.callerSymbolId === current.id ? edge.calleeSymbolId : edge.callerSymbolId;
        if (!nextId || visitedSymbols.has(nextId)) continue;
        visitedSymbols.add(nextId);
        queue.push({ id: nextId, depth: current.depth + 1 });
      }
    }
  }

  const dependencyDirection = input.direction === 'dependencies' || input.direction === 'dependents' || input.direction === 'both'
    ? input.direction : undefined;
  const visitedFiles = new Set<string>(normalizedFile ? [normalizedFile] : []);
  if (normalizedFile && dependencyDirection) {
    const outgoing = new Map<string, DependencyEdge[]>();
    const incoming = new Map<string, DependencyEdge[]>();
    for (const edge of tableValues(snapshot.dependencyEdges, 200_000)) {
      appendEdge(outgoing, normalizePath(edge.fromPath), edge);
      appendEdge(incoming, normalizePath(edge.toPath), edge);
    }
    const queue = [{ path: normalizedFile, depth: 0 }];
    for (let cursor = 0; cursor < queue.length && selectedDependencies.size < MAX_RETRIEVAL_RESULTS; cursor += 1) {
      const current = queue[cursor]!;
      if (current.depth >= depthLimit) continue;
      const edges = [
        ...(dependencyDirection !== 'dependencies' ? incoming.get(current.path) ?? [] : []),
        ...(dependencyDirection !== 'dependents' ? outgoing.get(current.path) ?? [] : [])
      ].sort(compareDependencyEdges);
      for (const edge of edges) {
        if (selectedDependencies.size >= MAX_RETRIEVAL_RESULTS) break;
        selectedDependencies.set(dependencyEdgeKey(edge), edge);
        const nextPath = normalizePath(edge.fromPath) === current.path ? normalizePath(edge.toPath) : normalizePath(edge.fromPath);
        if (visitedFiles.has(nextPath)) continue;
        visitedFiles.add(nextPath);
        queue.push({ path: nextPath, depth: current.depth + 1 });
      }
    }
  }

  const symbols = [...visitedSymbols]
    .map((id) => snapshot.symbols[id])
    .filter((symbol): symbol is SymbolRecord => symbol !== undefined)
    .slice(0, MAX_RETRIEVAL_RESULTS);
  if (dependencyDirection) {
    for (const symbol of tableValues(snapshot.symbols)) {
      if (symbols.length >= MAX_RETRIEVAL_RESULTS) break;
      if (visitedFiles.has(normalizePath(symbol.filePath)) && !visitedSymbols.has(symbol.id)) {
        visitedSymbols.add(symbol.id);
        symbols.push(symbol);
      }
    }
  }
  const calls = [...selectedCalls.values()];
  const dependencies = [...selectedDependencies.values()];
  const evidence = new Map<string, EvidenceReference>();
  for (const symbol of symbols) {
    const item: EvidenceReference = { path: symbol.filePath, startLine: symbol.location.startLine, endLine: symbol.location.endLine, symbolId: symbol.id, evidenceType: 'dependency' };
    evidence.set(`${item.path}\0${item.symbolId}`, item);
  }
  for (const edge of calls) {
    const item: EvidenceReference = { path: edge.location.path, startLine: edge.location.startLine, endLine: edge.location.endLine, symbolId: edge.callerSymbolId, evidenceType: 'dependency' };
    evidence.set(`${item.path}\0${item.symbolId}\0${item.startLine}`, item);
  }
  for (const edge of dependencies) {
    for (const edgePath of [edge.fromPath, edge.toPath]) evidence.set(`${edgePath}\0${edge.kind}`, { path: edgePath, evidenceType: 'dependency' });
  }
  return resultEnvelope(
    `${calls.length} call edges and ${dependencies.length} dependency edges within depth ${depthLimit}.`,
    [...evidence.values()].slice(0, MAX_RETRIEVAL_RESULTS),
    { symbols, calls, dependencies }
  );
}

export function buildArchitectureRulesResponse(definitions: readonly ArchitectureRuleDefinition[], includeDisabled: boolean): McpResponseEnvelope {
  const builtInRuleIds = new Set(BUILT_IN_ARCHITECTURE_RULES.map((rule) => rule.id));
  const rules: ArchitectureRule[] = definitions
    .filter((rule) => includeDisabled || rule.enabled)
    .slice(0, MAX_RETRIEVAL_RESULTS)
    .map((rule) => ({
      id: rule.id,
      name: rule.name.slice(0, 500),
      description: rule.description.slice(0, 2_000),
      severity: rule.severity,
      source: builtInRuleIds.has(rule.id) ? 'convention' : 'configuration',
      evidence: builtInRuleIds.has(rule.id) ? [] : [{ path: ARCHITECTURE_RULE_FILE, evidenceType: 'architecture' }]
    }));
  const evidence: EvidenceReference[] = rules.flatMap((rule) => rule.evidence);
  return resultEnvelope(`${rules.length} architecture rules are enabled or requested.`, evidence, { rules, includeDisabled });
}

function resultEnvelope(summary: string, evidence: EvidenceReference[], data: Record<string, unknown>): McpResponseEnvelope {
  return { summary, evidence, constraints: ['Search uses local indexed metadata; full source content is not returned.'], nextBestActions: [], data };
}
function termsOf(text: string): string[] { return text.toLowerCase().split(/[^a-z0-9_$.-]+/).filter((term) => term.length > 1); }
function ranked<T>(values: readonly T[], describe: (item: T) => string, terms: readonly string[], requestedLimit = MAX_RETRIEVAL_RESULTS): T[] {
  const limit = Number.isSafeInteger(requestedLimit) ? Math.min(MAX_RETRIEVAL_RESULTS, Math.max(0, requestedLimit)) : MAX_RETRIEVAL_RESULTS;
  const top: { readonly value: T; readonly score: number; readonly description: string }[] = [];
  for (const value of values) {
    const description = describe(value);
    const normalized = description.toLowerCase();
    const score = terms.reduce((sum, term) => sum + (normalized.includes(term) ? 1 : 0), 0);
    if (score === 0 || limit === 0) continue;
    let low = 0;
    let high = top.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const current = top[middle]!;
      if (current.score > score || (current.score === score && current.description.localeCompare(description) <= 0)) low = middle + 1;
      else high = middle;
    }
    if (low >= limit) continue;
    top.splice(low, 0, { value, score, description });
    if (top.length > limit) top.pop();
  }
  return top.map((entry) => entry.value);
}
function findSymbols(snapshot: IndexSnapshot, query: string, limit: number, languages?: readonly string[]): McpResponseEnvelope {
  const symbols: SymbolRecord[] = ranked(Object.values(snapshot.symbols).filter((s) => !languages?.length || languages.includes(s.languageId)), (s) => `${s.name} ${s.qualifiedName} ${s.signature ?? ''} ${s.documentationSummary ?? ''}`, termsOf(query)).slice(0, limit);
  return resultEnvelope(`${symbols.length} matching symbols.`, symbols.map((s) => ({ path: s.filePath, startLine: s.location.startLine, endLine: s.location.endLine, symbolId: s.id, evidenceType: 'source' })), { symbols });
}
function appendEdge<T>(map: Map<string, T[]>, key: string, edge: T): void { const items = map.get(key) ?? []; items.push(edge); map.set(key, items); }
function* tableValues<T>(table: Record<string, T>, limit = Number.MAX_SAFE_INTEGER): Iterable<T> {
  let count = 0;
  for (const key in table) {
    if (!Object.hasOwn(table, key)) continue;
    const value = table[key];
    if (value === undefined) continue;
    yield value;
    if (++count >= limit) break;
  }
}
function callEdgeKey(edge: CallEdge): string { return `${edge.callerSymbolId}\0${edge.calleeSymbolId ?? ''}\0${edge.location.path}\0${edge.location.startLine}\0${edge.location.startColumn}`; }
function dependencyEdgeKey(edge: DependencyEdge): string { return `${normalizePath(edge.fromPath)}\0${normalizePath(edge.toPath)}\0${edge.kind}`; }
function compareCallEdges(left: CallEdge, right: CallEdge): number {
  return left.location.path.localeCompare(right.location.path) || left.location.startLine - right.location.startLine
    || left.location.startColumn - right.location.startColumn || left.callerSymbolId.localeCompare(right.callerSymbolId);
}
function compareDependencyEdges(left: DependencyEdge, right: DependencyEdge): number {
  return left.fromPath.localeCompare(right.fromPath) || left.toPath.localeCompare(right.toPath) || left.kind.localeCompare(right.kind);
}

if (require.main === module) {
  void startMcpServerProcess().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown startup failure';
    process.stderr.write(`ContextProvider MCP startup failed: ${message}\n`);
    process.exitCode = 1;
  });
}
