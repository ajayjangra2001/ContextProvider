import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Readable, Writable } from 'node:stream';
import type { IndexStatus } from '../types';
import { McpToolError, PermissionDeniedError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { McpToolRegistry } from './mcp-tool-registry';
import { McpResponseEnvelopeSchema, type McpResponseEnvelope } from './tool-schemas';
import { redactSecretsInValue } from '../utils/redaction';
import { MCP_SERVER_VERSION } from '../constants';
import { estimateTokens } from '../utils/tokens';
import { fitMcpResponseToBudget, toolResult } from './response-budget';

export interface McpResponseExecutionInfo {
  readonly requestId: string | number;
  readonly executionId: string;
  readonly serverSessionId: string;
  readonly status: 'success' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly completedAt: string;
  readonly responseBytes: number;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
  readonly indexRevision?: string;
}
export interface McpServerOptions {
  readonly registry: McpToolRegistry;
  readonly hasConsent: () => boolean | Promise<boolean>;
  readonly getIndexStatus: () => Promise<IndexStatus>;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'error'>;
  readonly timeoutMs?: number;
  readonly maxConcurrentCalls?: number;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly getIndexRevision?: () => string | undefined | Promise<string | undefined>;
  readonly onToolStart?: (
    toolName: string,
    requestId: string | number,
    startedAt: string,
    identity: Pick<McpResponseExecutionInfo, 'executionId' | 'serverSessionId'>
  ) => Promise<void> | void;
  readonly onToolResponse?: (toolName: string, response: McpResponseEnvelope, durationMs: number, execution: McpResponseExecutionInfo) => Promise<void> | void;
}
export interface JsonRpcRequest { readonly jsonrpc: '2.0'; readonly id: string | number; readonly method: string; readonly params?: unknown; }
export interface JsonRpcResponse { readonly jsonrpc: '2.0'; readonly id: string | number | null; readonly result?: unknown; readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }; }
interface ActiveCall { readonly controller: AbortController; }
const MAX_JSON_RPC_MESSAGE_BYTES = 1_000_000;

/** Minimal MCP 2025-06-18 JSON-RPC server over newline-delimited stdio. */
export class McpServer {
  private input: Readable | undefined;
  private output: Writable | undefined;
  private buffer = '';
  private readonly active = new Map<string | number, ActiveCall>();
  private readonly serverSessionId = randomUUID();
  private initialized = false;
  private disposed = false;
  private onDataListener: ((chunk: Buffer | string) => void) | undefined;
  private onEndListener: (() => void) | undefined;

  public constructor(private readonly options: McpServerOptions) {}

  public start(input: Readable = process.stdin, output: Writable = process.stdout): this {
    if (this.disposed) throw new Error('Cannot start a disposed MCP server.');
    if (this.input) return this;
    this.input = input; this.output = output;
    this.onDataListener = (chunk): void => {
      const incoming = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.buffer += incoming;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (Buffer.byteLength(line, 'utf8') > MAX_JSON_RPC_MESSAGE_BYTES) this.write(jsonError(null, -32600, 'MCP request exceeds the message size limit.'));
        else if (line) void this.processLine(line);
      }
      if (Buffer.byteLength(this.buffer, 'utf8') > MAX_JSON_RPC_MESSAGE_BYTES) {
        this.buffer = '';
        this.write(jsonError(null, -32600, 'MCP request exceeds the message size limit.'));
      }
    };
    input.on('data', this.onDataListener);
    this.onEndListener = (): void => {
      const finalLine = this.buffer.trim();
      this.buffer = '';
      if (finalLine) void this.processLine(finalLine);
      for (const call of this.active.values()) call.controller.abort(new Error('MCP input stream closed.'));
      this.dispose();
    };
    input.on('end', this.onEndListener);
    return this;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.input && this.onDataListener) this.input.off('data', this.onDataListener);
    if (this.input && this.onEndListener) this.input.off('end', this.onEndListener);
    for (const call of this.active.values()) call.controller.abort(new Error('MCP server disposed.'));
    this.active.clear();
  }

  /** Exposed for protocol adapters and deterministic in-process tests. */
  public async handleMessage(value: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isObject(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string') return jsonError(null, -32600, 'Invalid JSON-RPC request.');
    const hasId = typeof value.id === 'string' || (typeof value.id === 'number' && Number.isFinite(value.id));
    const id = hasId ? value.id as string | number : undefined;
    if (!hasId && value.method === 'notifications/cancelled') { this.cancelRequest(value.params); return undefined; }
    if (!hasId && value.method === 'notifications/initialized') { this.initialized = true; return undefined; }
    if (!hasId) return undefined;
    switch (value.method) {
      case 'initialize': return this.initialize(id!);
      case 'ping': return { jsonrpc: '2.0', id: id!, result: {} };
      case 'tools/list':
        if (!this.initialized) return jsonError(id!, -32002, 'Initialize the MCP session before listing tools.');
        return { jsonrpc: '2.0', id: id!, result: { tools: this.options.registry.listTools().map((tool) => ({ ...tool, outputSchema: responseJsonSchema })) } };
      case 'tools/call':
        if (!this.initialized) return toolErrorResponse(id!, makeEnvelope('MCP session is not initialized.', 'MCP_NOT_INITIALIZED', ['Initialize the MCP session and retry.']));
        return this.callTool(id!, value.params);
      default: return jsonError(id!, -32601, 'Method not found.');
    }
  }

  private initialize(id: string | number): JsonRpcResponse {
    this.initialized = true;
    return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: this.options.serverName ?? 'contextprovider', version: this.options.serverVersion ?? MCP_SERVER_VERSION }, instructions: 'Use local indexed workspace evidence. Tool calls require workspace consent and a ready index.' } };
  }

  private async callTool(id: string | number, params: unknown): Promise<JsonRpcResponse> {
    if (this.disposed) return toolErrorResponse(id, makeEnvelope('The MCP server is shutting down.', 'SERVER_SHUTTING_DOWN', ['Reconnect to the local MCP server and retry.']));
    if (this.active.size >= boundedInteger(this.options.maxConcurrentCalls, 4, 1, 16)) return toolErrorResponse(id, makeEnvelope('Too many concurrent tool calls.', 'RATE_LIMITED', ['Retry after another tool call completes.']));
    if (this.active.has(id)) return toolErrorResponse(id, makeEnvelope('A request with this identifier is already active.', 'DUPLICATE_REQUEST_ID', ['Retry with a unique request identifier.']));
    const controller = new AbortController();
    const activeCall = { controller };
    this.active.set(id, activeCall);
    const startedAt = Date.now();
    const startedMonotonicAt = performance.now();
    const startedAtIso = new Date(startedAt).toISOString();
    const executionId = randomUUID();
    const initialRequest = isObject(params) ? params : {};
    let toolName = typeof initialRequest.name === 'string' && initialRequest.name.length <= 64 ? initialRequest.name : 'unknown';
    let completedResponse: JsonRpcResponse | undefined;
    const respond = async (response: McpResponseEnvelope, isError: boolean, status: McpResponseExecutionInfo['status']): Promise<JsonRpcResponse> => {
      if (completedResponse) return completedResponse;
      const fitted = fitMcpResponseToBudget(id, toolName, response, isError);
      const rpcResponse: JsonRpcResponse = { jsonrpc: '2.0', id, result: toolResult(fitted.response, isError) };
      completedResponse = rpcResponse;
      const serialized = JSON.stringify(rpcResponse);
      let indexRevision: string | undefined;
      try { indexRevision = await this.options.getIndexRevision?.(); }
      catch { this.options.logger?.warn('mcp.index-revision.read-failed'); }
      const completedAt = Date.now();
      const info: McpResponseExecutionInfo = {
        requestId: id,
        executionId,
        serverSessionId: this.serverSessionId,
        status,
        startedAt: startedAtIso,
        completedAt: new Date(completedAt).toISOString(),
        responseBytes: Buffer.byteLength(serialized, 'utf8'),
        estimatedTokens: estimateTokens(serialized),
        truncated: fitted.truncated,
        ...(indexRevision ? { indexRevision } : {})
      };
      const durationMs = Math.max(0, performance.now() - startedMonotonicAt);
      try { await this.options.onToolResponse?.(toolName, fitted.response, durationMs, info); }
      catch { this.options.logger?.warn('mcp.telemetry-record-failed'); }
      return rpcResponse;
    };
    try {
      return await this.withTimeout(async () => {
        const request = isObject(params) ? params : {};
        const definition = this.options.registry.get(toolName);
        if (!definition) { toolName = 'unknown'; throw new McpToolError('Unknown tool.'); }
        // Validate before touching workspace services.
        const input = this.options.registry.validateInput(toolName, request.arguments ?? {});
        if (!(await this.options.hasConsent())) throw new PermissionDeniedError('Workspace consent is required before using ContextProvider tools.');
        if (controller.signal.aborted) throw new McpToolError('Tool call was cancelled.');
        const status = await this.options.getIndexStatus();
        if (controller.signal.aborted) throw new McpToolError('Tool call was cancelled.');
        if (status.state !== 'ready') throw new McpToolError('The workspace index is not ready.', { retryable: true });
        if (controller.signal.aborted) throw new McpToolError('Tool call was cancelled.');
        try { await this.options.onToolStart?.(toolName, id, startedAtIso, { executionId, serverSessionId: this.serverSessionId }); }
        catch { this.options.logger?.warn('mcp.telemetry-start-failed'); }
        if (controller.signal.aborted) throw new McpToolError('Tool call was cancelled.');
        const rawResponse = await this.options.registry.invoke(toolName, input, controller.signal);
        if (controller.signal.aborted) throw new McpToolError('Tool call was cancelled.');
        const response = sanitizeResponse(rawResponse);
        const rpcResponse = await respond(response, false, 'success');
        this.options.logger?.info('mcp.tool.completed', { tool: toolName, durationMs: Date.now() - startedAt });
        return rpcResponse;
      }, activeCall);
    } catch (error) {
      const response = sanitizeResponse(errorEnvelope(error));
      this.options.logger?.warn('mcp.tool.failed', { tool: toolName, code: response.data.code, durationMs: Date.now() - startedAt });
      const status = controller.signal.aborted && !(controller.signal.reason instanceof McpToolError) ? 'cancelled' : 'failed';
      return respond(response, true, status);
    } finally { this.active.delete(id); }
  }

  private async withTimeout<T>(operation: () => Promise<T>, call: ActiveCall): Promise<T> {
    const timeoutMs = boundedInteger(this.options.timeoutMs, 15_000, 100, 120_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    try {
      const aborted = new Promise<T>((_, reject) => {
        abortListener = (): void => {
          const reason: unknown = call.controller.signal.reason;
          reject(reason instanceof McpToolError ? reason : new McpToolError('Tool call was cancelled.'));
        };
        if (call.controller.signal.aborted) abortListener();
        else call.controller.signal.addEventListener('abort', abortListener, { once: true });
      });
      const running = Promise.resolve().then(operation);
      return await Promise.race([running, aborted, new Promise<T>(() => {
        timer = setTimeout(() => { call.controller.abort(new McpToolError(`Tool call timed out after ${timeoutMs} ms.`, { retryable: true })); }, timeoutMs);
      })]);
    } finally { if (timer) clearTimeout(timer); if (abortListener) call.controller.signal.removeEventListener('abort', abortListener); }
  }

  private cancelRequest(params: unknown): void {
    if (!isObject(params)) return;
    const requestId = params.requestId;
    if (typeof requestId === 'string' || typeof requestId === 'number') this.active.get(requestId)?.controller.abort(new Error('Cancelled by client.'));
  }

  private async processLine(line: string): Promise<void> {
    let parsed: unknown;
    try { parsed = JSON.parse(line) as unknown; }
    catch { this.write(jsonError(null, -32700, 'Parse error.')); return; }
    const response = await this.handleMessage(parsed);
    if (response) this.write(response);
  }
  private write(message: JsonRpcResponse): void { this.output?.write(`${JSON.stringify(message)}\n`); }
}

export const responseJsonSchema = {
  type: 'object', required: ['summary', 'evidence', 'constraints', 'nextBestActions', 'data'], additionalProperties: false,
  properties: { summary: { type: 'string' }, evidence: { type: 'array', items: { type: 'object', required: ['path', 'evidenceType'], properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' }, symbolId: { type: 'string' }, evidenceType: { type: 'string', enum: ['source', 'test', 'documentation', 'architecture', 'history', 'dependency'] } } } }, constraints: { type: 'array', items: { type: 'string' } }, nextBestActions: { type: 'array', items: { type: 'string' } }, data: { type: 'object' } }
} as const;

function toolErrorResponse(id: string | number | null, response: McpResponseEnvelope): JsonRpcResponse { return { jsonrpc: '2.0', id, result: toolResult(response, true) }; }
function makeEnvelope(summary: string, code: string, nextBestActions: readonly string[]): McpResponseEnvelope { return McpResponseEnvelopeSchema.parse({ summary, evidence: [], constraints: [], nextBestActions, data: { code } }); }
function errorEnvelope(error: unknown): McpResponseEnvelope {
  if (error instanceof PermissionDeniedError) return makeEnvelope(error.message, error.code, ['Grant workspace consent and retry.']);
  if (error instanceof McpToolError) return makeEnvelope(redactError(error.message), error.code, error.retryable ? ['Retry after the index or service is ready.'] : ['Check the tool input and retry.']);
  return makeEnvelope('The MCP tool failed.', 'MCP_TOOL_FAILED', ['Check local logs for a sanitized failure event.']);
}
function sanitizeResponse(response: McpResponseEnvelope): McpResponseEnvelope {
  return McpResponseEnvelopeSchema.parse(redactSecretsInValue(response));
}
function redactError(message: string): string { return message.slice(0, 500).replace(/(?:password|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, '[REDACTED]'); }
function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number { return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value!)) : fallback; }
function jsonError(id: string | number | null, code: number, message: string): JsonRpcResponse { return { jsonrpc: '2.0', id, error: { code, message } }; }
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
