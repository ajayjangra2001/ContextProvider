import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach } from 'vitest';
import { describe, expect, it } from 'vitest';
import { emptyIndex, serializeIndex } from '../../src/indexing/index-serializer';
import { buildArchitectureRulesResponse, buildSymbolGraphResponse, createMcpServerOptions } from '../../src/mcp/mcp-server-entry';
import { BUILT_IN_ARCHITECTURE_RULES } from '../../src/analysis/architecture-rules';
import type { CallEdge, DependencyEdge, SymbolRecord } from '../../src/types';
import { GetSymbolGraphInputSchema, LatestContextPackPreviewSchema, LatestToolResponsePreviewSchema, type GetSymbolGraphInput } from '../../src/mcp/tool-schemas';
import { McpServer } from '../../src/mcp/mcp-server';
import { LocalMetricsStore } from '../../src/telemetry/local-metrics-store';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function symbol(id: string, filePath: string): SymbolRecord {
  return {
    id, filePath, name: id, qualifiedName: id, kind: 'function', languageId: 'typescript',
    location: { path: filePath, startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 },
    exported: true, decorators: [], dependencies: [], testRelationships: []
  };
}
function call(callerSymbolId: string, calleeSymbolId: string): CallEdge {
  return {
    callerSymbolId, calleeSymbolId, calleeName: calleeSymbolId, isResolved: true,
    location: { path: 'src/calls.ts', startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 }
  };
}
function input(value: Partial<GetSymbolGraphInput>): GetSymbolGraphInput {
  return GetSymbolGraphInputSchema.parse(value);
}

describe('buildSymbolGraphResponse', () => {
  it('honors caller direction and depth for symbol roots', () => {
    const snapshot = emptyIndex();
    snapshot.symbols = { target: symbol('target', 'src/target.ts'), caller: symbol('caller', 'src/caller.ts'), ancestor: symbol('ancestor', 'src/ancestor.ts'), callee: symbol('callee', 'src/callee.ts') };
    snapshot.callEdges = { one: call('caller', 'target'), two: call('ancestor', 'caller'), three: call('target', 'callee') };

    const result = buildSymbolGraphResponse(snapshot, input({ symbolId: 'target', direction: 'callers', depth: 1 }));
    expect((result.data.calls as CallEdge[]).map((edge) => [edge.callerSymbolId, edge.calleeSymbolId])).toEqual([['caller', 'target']]);
    expect((result.data.symbols as SymbolRecord[]).map((item) => item.id).sort()).toEqual(['caller', 'target']);
  });

  describe('MCP subprocess metrics and preview integration', () => {
    it('records real tool execution metrics and writes bounded response and context-pack previews', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-mcp-state-'));
      temporaryRoots.push(root);
      const workspace = path.join(root, 'workspace');
      const storage = path.join(root, 'storage');
      await fs.mkdir(workspace, { recursive: true });
      await fs.mkdir(storage, { recursive: true });
      const indexPath = path.join(storage, 'index.json');
      const consentPath = path.join(storage, 'consent.json');
      const completionPath = path.join(storage, 'index-complete');
      const metricsPath = path.join(storage, 'metrics.json');
      const latestPackPath = path.join(storage, 'latest-pack.json');
      const latestResponsePath = path.join(storage, 'latest-response.json');
      const snapshot = emptyIndex();
      snapshot.metadata.updatedAt = '2025-01-01T00:00:00.000Z';
      await fs.writeFile(indexPath, serializeIndex(snapshot));
      await fs.writeFile(consentPath, JSON.stringify({ enabled: true }));
      await fs.writeFile(completionPath, 'ready');

      const server = new McpServer(createMcpServerOptions({
        CONTEXTPROVIDER_WORKSPACE: workspace,
        CONTEXTPROVIDER_INDEX_PATH: indexPath,
        CONTEXTPROVIDER_CONSENT_PATH: consentPath,
        CONTEXTPROVIDER_INDEX_COMPLETE_PATH: completionPath,
        CONTEXTPROVIDER_METRICS_PATH: metricsPath,
        CONTEXTPROVIDER_LATEST_PACK_PATH: latestPackPath,
        CONTEXTPROVIDER_LATEST_RESPONSE_PATH: latestResponsePath
      }));
      await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await server.handleMessage({
        jsonrpc: '2.0', id: 'opaque-search-id', method: 'tools/call',
        params: { name: 'search_code', arguments: { query: 'private-query-text' } }
      });

      const metrics = await new LocalMetricsStore(metricsPath).getSnapshot();
      const metricsJson = await fs.readFile(metricsPath, 'utf8');
      expect(metrics.toolCalls).toBe(1);
      expect(metrics.toolCallsByName.search_code).toBe(1);
      expect(metrics.toolExecutions[0]).toMatchObject({
        toolName: 'search_code',
        status: 'success',
        executionId: expect.any(String),
        protocolRequestId: metrics.toolExecutions[0]?.requestId,
        serverSessionId: expect.any(String),
        estimator: 'unicode-codepoints-div-4/v1',
        indexRevision: '2025-01-01T00:00:00.000Z'
      });
      expect(metrics.toolExecutions[0]?.requestId).not.toContain('opaque-search-id');
      expect(metrics.toolExecutions[0]?.workspaceId).not.toContain(workspace);
      expect(metricsJson).not.toContain('private-query-text');
      expect(metricsJson).not.toContain(workspace);
      const searchPreview = LatestToolResponsePreviewSchema.parse(JSON.parse(await fs.readFile(latestResponsePath, 'utf8')) as unknown);
      expect(searchPreview).toMatchObject({
        toolName: 'search_code',
        requestId: metrics.toolExecutions[0]?.requestId,
        executionId: metrics.toolExecutions[0]?.executionId,
        protocolRequestId: metrics.toolExecutions[0]?.protocolRequestId,
        serverSessionId: metrics.toolExecutions[0]?.serverSessionId,
        indexRevision: metrics.toolExecutions[0]?.indexRevision
      });

      await server.handleMessage({
        jsonrpc: '2.0', id: 'opaque-plan-id', method: 'tools/call',
        params: { name: 'plan_feature', arguments: { feature: 'Export CSV' } }
      });
      const pack = LatestContextPackPreviewSchema.parse(JSON.parse(await fs.readFile(latestPackPath, 'utf8')) as unknown);
      expect(pack.content.length).toBeGreaterThan(0);
      const finalMetrics = await new LocalMetricsStore(metricsPath).getSnapshot();
      expect(finalMetrics.toolCalls).toBe(2);
      expect(pack).toMatchObject({
        requestId: finalMetrics.toolExecutions[1]?.requestId,
        executionId: finalMetrics.toolExecutions[1]?.executionId,
        protocolRequestId: finalMetrics.toolExecutions[1]?.protocolRequestId,
        serverSessionId: finalMetrics.toolExecutions[1]?.serverSessionId,
        indexRevision: finalMetrics.toolExecutions[1]?.indexRevision,
        returnedTokens: finalMetrics.toolExecutions[1]?.estimatedTokens,
        responseBytes: finalMetrics.toolExecutions[1]?.responseBytes,
        estimator: finalMetrics.toolExecutions[1]?.estimator
      });
      server.dispose();
    });
  });

  describe('buildArchitectureRulesResponse', () => {
    it('returns the established architecture-rule envelope from enabled local definitions', () => {
      const configured = {
        id: 'local.naming', name: 'Naming', description: 'Names follow convention.', kind: 'naming-conventions' as const,
        severity: 'warning' as const, enabled: true, pattern: '.*'
      };
      const response = buildArchitectureRulesResponse([...BUILT_IN_ARCHITECTURE_RULES, configured], false);
      expect(response.data.rules).toEqual([{
        id: 'local.naming', name: 'Naming', description: 'Names follow convention.',
        severity: 'warning', source: 'configuration', evidence: [{ path: '.contextprovider/rules.json', evidenceType: 'architecture' }]
      }]);
      expect(response.evidence).toEqual([{ path: '.contextprovider/rules.json', evidenceType: 'architecture' }]);
    });
  });

  it('limits dependency traversal to the requested direction and depth', () => {
    const snapshot = emptyIndex();
    snapshot.symbols = { a: symbol('a', 'src/a.ts'), b: symbol('b', 'src/b.ts'), c: symbol('c', 'src/c.ts') };
    const edge = (fromPath: string, toPath: string): DependencyEdge => ({ fromPath, toPath, kind: 'import', symbolNames: [] });
    snapshot.dependencyEdges = {
      forward: edge('src/a.ts', 'src/b.ts'),
      next: edge('src/b.ts', 'src/c.ts'),
      reverse: edge('src/parent.ts', 'src/a.ts')
    };

    const result = buildSymbolGraphResponse(snapshot, input({ filePath: 'src/a.ts', direction: 'dependencies', depth: 1 }));
    expect(result.data.dependencies).toEqual([edge('src/a.ts', 'src/b.ts')]);
    expect((result.data.symbols as SymbolRecord[]).map((item) => item.id).sort()).toEqual(['a', 'b']);
  });
});
