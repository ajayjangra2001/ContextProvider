import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeLatestContextPreview } from '../../src/mcp/latest-context-preview';
import { LatestContextPackPreviewSchema, LatestToolResponsePreviewSchema } from '../../src/mcp/tool-schemas';
import { writeLatestToolResponsePreview } from '../../src/mcp/latest-tool-response-preview';
import type { McpResponseEnvelope } from '../../src/mcp/tool-schemas';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('cross-process context preview persistence', () => {
  it('atomically writes a validated latest context pack for extension-side refresh', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-preview-'));
    roots.push(root);
    const file = path.join(root, 'state', 'latest-pack.json');
    const response: McpResponseEnvelope = {
      summary: 'Generated context.',
      evidence: [{ path: 'src/index.ts', startLine: 3, evidenceType: 'source' }],
      constraints: [],
      nextBestActions: [],
      data: { context: '# Evidence\nUse the cited local excerpt.' }
    };

    await writeLatestContextPreview(file, 'understand_project', response, {
      requestId: 'hashed-context-request',
      protocolRequestId: 'hashed-context-request',
      executionId: 'execution-context',
      serverSessionId: 'server-session',
      completedAt: '2025-01-01T00:00:00.042Z',
      responseBytes: 240,
      estimatedTokens: 60,
      estimator: 'unicode-codepoints-div-4/v1',
      indexRevision: 'rev-pack'
    });
    const preview = LatestContextPackPreviewSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')) as unknown);
    expect(preview).toMatchObject({
      schemaVersion: 1,
      summary: response.summary,
      content: response.data.context,
      intent: 'understand_project',
      estimatedTokens: expect.any(Number),
      previewExcerptTokens: expect.any(Number),
      requestId: 'hashed-context-request',
      protocolRequestId: 'hashed-context-request',
      executionId: 'execution-context',
      serverSessionId: 'server-session',
      generatedAt: '2025-01-01T00:00:00.042Z',
      responseBytes: 240,
      returnedTokens: 60,
      estimator: 'unicode-codepoints-div-4/v1',
      indexRevision: 'rev-pack',
      evidence: response.evidence
    });
    expect((await fs.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('stores bounded response metadata and evidence without persisting result data or source snippets', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-response-preview-'));
    roots.push(root);
    const file = path.join(root, 'state', 'latest-response.json');
    const response: McpResponseEnvelope = {
      summary: 'Found one relevant symbol.',
      evidence: [{ path: 'src/auth.ts', startLine: 10, endLine: 12, evidenceType: 'source' }],
      constraints: [],
      nextBestActions: [],
      data: { excerpt: 'private source snippet', token: 'secret-value' }
    };

    await writeLatestToolResponsePreview(file, 'search_code', response, {
      requestId: 'hashed-request',
      protocolRequestId: 'hashed-request',
      executionId: 'execution-response',
      serverSessionId: 'server-session',
      toolName: 'search_code',
      status: 'success',
      startedAt: '2025-01-01T00:00:00.000Z',
      completedAt: '2025-01-01T00:00:00.042Z',
      responseBytes: 240,
      estimatedTokens: 60,
      estimator: 'unicode-codepoints-div-4/v1',
      resultCount: 1,
      indexRevision: 'rev-1',
      truncated: false
    });

    const raw = await fs.readFile(file, 'utf8');
    const preview = LatestToolResponsePreviewSchema.parse(JSON.parse(raw) as unknown);
    expect(preview).toMatchObject({
      toolName: 'search_code',
      responseBytes: 240,
      estimatedTokens: 60,
      resultCount: 1,
      indexRevision: 'rev-1',
      requestId: 'hashed-request',
      protocolRequestId: 'hashed-request',
      executionId: 'execution-response',
      serverSessionId: 'server-session',
      estimator: 'unicode-codepoints-div-4/v1'
    });
    expect(raw).not.toContain('private source snippet');
    expect(raw).not.toContain('secret-value');
    expect(raw).not.toContain('"data"');
  });

  it('does not let a late stale execution overwrite the latest response preview', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-preview-order-'));
    roots.push(root);
    const file = path.join(root, 'state', 'latest-response.json');
    const write = (summary: string, completedAt: string, executionId: string) => writeLatestToolResponsePreview(file, 'search_code', {
      summary, evidence: [], constraints: [], nextBestActions: [], data: {}
    }, {
      requestId: 'reused-protocol-hash',
      protocolRequestId: 'reused-protocol-hash',
      executionId,
      serverSessionId: 'server-session',
      toolName: 'search_code',
      status: 'success',
      startedAt: completedAt,
      completedAt,
      resultCount: 0,
      truncated: false
    });

    await write('Newer response', '2025-01-01T00:00:00.200Z', 'execution-new');
    await write('Older response', '2025-01-01T00:00:00.100Z', 'execution-old');
    const preview = LatestToolResponsePreviewSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')) as unknown);
    expect(preview).toMatchObject({ summary: 'Newer response', executionId: 'execution-new' });
  });

  it('keeps legacy response measurements unknown when the preview omitted them', () => {
    const parsed = LatestToolResponsePreviewSchema.parse({
      schemaVersion: 1,
      generatedAt: '2025-01-01T00:00:00.000Z',
      toolName: 'search_code',
      summary: 'Legacy response',
      resultCount: 1,
      truncated: false,
      evidence: []
    });
    expect(parsed.responseBytes).toBeUndefined();
    expect(parsed.estimatedTokens).toBeUndefined();
    expect(parsed.requestId).toBeUndefined();
    expect(parsed.estimator).toBeUndefined();
  });

  it('accepts legacy context-pack previews without request or returned-response measurements', () => {
    const parsed = LatestContextPackPreviewSchema.parse({
      schemaVersion: 1,
      generatedAt: '2025-01-01T00:00:00.000Z',
      summary: 'Legacy pack',
      content: 'Pack text',
      intent: 'understand_project',
      estimatedTokens: 2,
      evidence: []
    });
    expect(parsed.requestId).toBeUndefined();
    expect(parsed.responseBytes).toBeUndefined();
    expect(parsed.returnedTokens).toBeUndefined();
    expect(parsed.indexRevision).toBeUndefined();
  });
});
