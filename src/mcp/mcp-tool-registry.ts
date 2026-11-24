import type { McpToolName } from '../types';
import { McpToolError } from '../utils/errors';
import { McpResponseEnvelopeSchema, ToolInputSchemas, type McpResponseEnvelope } from './tool-schemas';
import type { McpToolBackend, ToolHandler } from './tool-handlers/types';
import { createSearchCodeHandler } from './tool-handlers/search-code';
import { createGetSymbolGraphHandler } from './tool-handlers/get-symbol-graph';
import { createGetArchitectureRulesHandler } from './tool-handlers/get-architecture-rules';
import { createFindReusableComponentsHandler } from './tool-handlers/find-reusable-components';
import { createFindSimilarImplementationsHandler } from './tool-handlers/find-similar-implementations';
import { createFindTestEvidenceHandler } from './tool-handlers/find-test-evidence';
import { createUnderstandProjectHandler } from './tool-handlers/understand-project';
import { createPlanFeatureHandler } from './tool-handlers/plan-feature';
import { createDiagnoseBugHandler } from './tool-handlers/diagnose-bug';
import { createGetChangeImpactHandler } from './tool-handlers/get-change-impact';

export interface McpToolDefinition {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly inputValidator: (value: unknown) => unknown;
  readonly outputValidator: (value: unknown) => McpResponseEnvelope;
  readonly handler: ToolHandler<unknown>;
}

const descriptions: Readonly<Record<McpToolName, string>> = {
  search_code: 'Searches the local ContextProvider index using semantic, symbol, or keyword search. Use before modifying code to find relevant files, symbols, and tests.',
  get_symbol_graph: 'Traverses callers, callees, and dependencies for a symbol or file. Use to inspect relationships and change impact.',
  get_architecture_rules: 'Returns configured architecture constraints. Use before proposing changes across project layers.',
  find_reusable_components: 'Finds reusable local components matching a need. Use before adding a new abstraction or utility.',
  find_similar_implementations: 'Finds similar implementations already in the workspace. Use to follow established project patterns.',
  find_test_evidence: 'Finds tests related to a symbol, file, or behavior. Use to plan verification before changing code.',
  understand_project: 'Explains project structure and execution flow using indexed evidence.',
  plan_feature: 'Plans a feature around existing implementations, constraints, and tests.',
  diagnose_bug: 'Investigates a symptom with evidence, tentative hypotheses, and test guidance.',
  get_change_impact: 'Estimates affected symbols, files, breaking risk, and tests for a proposed change.'
};

const inputJsonSchemas: Readonly<Record<McpToolName, Readonly<Record<string, unknown>>>> = {
  search_code: { type: 'object', properties: { query: { type: 'string', minLength: 1 }, mode: { type: 'string', enum: ['hybrid', 'keyword', 'symbol', 'semantic'] }, limit: { type: 'integer', minimum: 1, maximum: 50 }, languageIds: { type: 'array', items: { type: 'string' } }, paths: { type: 'array', items: { type: 'string' } } }, required: ['query'], additionalProperties: false },
  get_symbol_graph: { type: 'object', properties: { symbolId: { type: 'string' }, filePath: { type: 'string' }, direction: { type: 'string', enum: ['callers', 'callees', 'both', 'dependencies', 'dependents'] }, depth: { type: 'integer', minimum: 1, maximum: 8 } }, anyOf: [{ required: ['symbolId'] }, { required: ['filePath'] }], additionalProperties: false },
  get_architecture_rules: { type: 'object', properties: { includeDisabled: { type: 'boolean' } }, additionalProperties: false },
  find_reusable_components: { type: 'object', properties: { query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 30 }, languageIds: { type: 'array', items: { type: 'string' } } }, required: ['query'], additionalProperties: false },
  find_similar_implementations: { type: 'object', properties: { query: { type: 'string', minLength: 1 }, symbolId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30 } }, anyOf: [{ required: ['query'] }, { required: ['symbolId'] }], additionalProperties: false },
  find_test_evidence: { type: 'object', properties: { symbolId: { type: 'string' }, filePath: { type: 'string' }, query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 30 } }, anyOf: [{ required: ['symbolId'] }, { required: ['filePath'] }, { required: ['query'] }], additionalProperties: false },
  understand_project: { type: 'object', properties: { topic: { type: 'string', minLength: 1, maxLength: 4000 }, depth: { type: 'string', enum: ['overview', 'detailed'] }, includeArchitecture: { type: 'boolean' }, includeDataFlow: { type: 'boolean' } }, required: ['topic'], additionalProperties: false },
  plan_feature: { type: 'object', properties: { feature: { type: 'string', minLength: 1, maxLength: 4000 }, scope: { type: 'string', maxLength: 2000 }, constraints: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 500 }, maxItems: 20 } }, required: ['feature'], additionalProperties: false },
  diagnose_bug: { type: 'object', properties: { symptom: { type: 'string', minLength: 1, maxLength: 4000 }, expectedBehavior: { type: 'string', maxLength: 2000 }, observedBehavior: { type: 'string', maxLength: 2000 }, errorOrLog: { type: 'string', maxLength: 4000 }, affectedArea: { type: 'string', maxLength: 500 } }, required: ['symptom'], additionalProperties: false },
  get_change_impact: { type: 'object', properties: { symbolOrFile: { type: 'string', minLength: 1, maxLength: 4000 }, proposedChange: { type: 'string', minLength: 1, maxLength: 4000 } }, required: ['symbolOrFile', 'proposedChange'], additionalProperties: false }
};

export class McpToolRegistry {
  private readonly tools = new Map<McpToolName, McpToolDefinition>();
  public constructor(tools: readonly McpToolDefinition[] = []) { for (const tool of tools) this.register(tool); }
  public register(tool: McpToolDefinition): void {
    if (this.tools.has(tool.name)) throw new McpToolError(`Tool is already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }
  public listTools(): readonly Pick<McpToolDefinition, 'name' | 'description' | 'inputSchema'>[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }
  public get(name: string): McpToolDefinition | undefined { return this.tools.get(name as McpToolName); }
  public validateInput(name: string, rawInput: unknown): unknown {
    const tool = this.get(name);
    if (!tool) throw new McpToolError(`Unknown tool: ${name}`);
    try { return tool.inputValidator(rawInput); }
    catch (cause) { throw new McpToolError(`Invalid input for ${name}: ${formatValidationError(cause)}`, { cause }); }
  }
  public async invoke(name: string, rawInput: unknown, signal: AbortSignal): Promise<McpResponseEnvelope> {
    const tool = this.get(name);
    if (!tool) throw new McpToolError(`Unknown tool: ${name}`);
    const input = this.validateInput(name, rawInput);
    if (signal.aborted) throw new McpToolError('Tool call was cancelled.');
    try { return tool.outputValidator(await tool.handler(input, signal)); }
    catch (cause) {
      if (cause instanceof McpToolError) throw cause;
      // Backend exception text may contain paths, snippets, or other private data.
      throw new McpToolError(`Tool ${name} failed.`, { cause, retryable: true });
    }
  }
}

export function createDefaultMcpToolRegistry(backend: McpToolBackend): McpToolRegistry {
  const handlers: Record<McpToolName, ToolHandler<unknown>> = {
    search_code: createSearchCodeHandler(backend) as ToolHandler<unknown>,
    get_symbol_graph: createGetSymbolGraphHandler(backend) as ToolHandler<unknown>,
    get_architecture_rules: createGetArchitectureRulesHandler(backend) as ToolHandler<unknown>,
    find_reusable_components: createFindReusableComponentsHandler(backend) as ToolHandler<unknown>,
    find_similar_implementations: createFindSimilarImplementationsHandler(backend) as ToolHandler<unknown>,
    find_test_evidence: createFindTestEvidenceHandler(backend) as ToolHandler<unknown>,
    understand_project: createUnderstandProjectHandler(backend) as ToolHandler<unknown>,
    plan_feature: createPlanFeatureHandler(backend) as ToolHandler<unknown>,
    diagnose_bug: createDiagnoseBugHandler(backend) as ToolHandler<unknown>,
    get_change_impact: createGetChangeImpactHandler(backend) as ToolHandler<unknown>
  };
  const tools = (Object.keys(handlers) as McpToolName[]).map((name) => {
    const inputSchema = ToolInputSchemas[name];
    return {
      name, description: descriptions[name], inputSchema: inputJsonSchemas[name], handler: handlers[name],
      inputValidator: (value: unknown): unknown => inputSchema.parse(value),
      outputValidator: (value: unknown): McpResponseEnvelope => McpResponseEnvelopeSchema.parse(value)
    };
  });
  return new McpToolRegistry(tools);
}

function formatValidationError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'issues' in error && Array.isArray(error.issues)) return error.issues.map((issue: { path?: unknown; message?: unknown }) => `${String(issue.path ?? '')}: ${String(issue.message ?? 'invalid value')}`).join('; ');
  return safeMessage(error);
}
function safeMessage(error: unknown): string { return error instanceof Error ? error.message.slice(0, 500) : 'Unknown error'; }
