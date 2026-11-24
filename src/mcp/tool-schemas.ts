import { z } from 'zod';
import type { EvidenceReference, FileRecord } from '../types';
import { isSafeWorkspaceRelativePath } from '../utils/paths';

const boundedText = z.string().trim().min(1).max(4_000);
const workspacePath = z.string().min(1).max(1_024).refine(isSafeWorkspaceRelativePath, 'Path must stay within the workspace.');
export const SearchCodeInputSchema = z.object({ query: boundedText, mode: z.enum(['hybrid', 'keyword', 'symbol', 'semantic']).default('hybrid'), limit: z.number().int().min(1).max(50).default(10), languageIds: z.array(z.string().min(1).max(40)).max(20).optional(), paths: z.array(workspacePath).max(20).optional() }).strict();
export const GetSymbolGraphInputSchema = z.object({ symbolId: z.string().min(1).max(500).optional(), filePath: workspacePath.optional(), direction: z.enum(['callers', 'callees', 'both', 'dependencies', 'dependents']).default('both'), depth: z.number().int().min(1).max(8).default(3) }).strict().refine((value) => Boolean(value.symbolId || value.filePath), 'Provide symbolId or filePath.');
export const GetArchitectureRulesInputSchema = z.object({ includeDisabled: z.boolean().default(false) }).strict();
export const FindReusableComponentsInputSchema = z.object({ query: boundedText, limit: z.number().int().min(1).max(30).default(10), languageIds: z.array(z.string().min(1).max(40)).max(20).optional() }).strict();
export const FindSimilarImplementationsInputSchema = z.object({ query: boundedText.optional(), symbolId: z.string().min(1).max(500).optional(), limit: z.number().int().min(1).max(30).default(10) }).strict().refine((value) => Boolean(value.query || value.symbolId), 'Provide query or symbolId.');
export const FindTestEvidenceInputSchema = z.object({ symbolId: z.string().min(1).max(500).optional(), filePath: workspacePath.optional(), query: boundedText.optional(), limit: z.number().int().min(1).max(30).default(10) }).strict().refine((value) => Boolean(value.symbolId || value.filePath || value.query), 'Provide symbolId, filePath, or query.');
export const UnderstandProjectInputSchema = z.object({ topic: boundedText, depth: z.enum(['overview', 'detailed']).default('overview'), includeArchitecture: z.boolean().default(true), includeDataFlow: z.boolean().default(true) }).strict();
export const PlanFeatureInputSchema = z.object({ feature: boundedText, scope: z.string().trim().max(2_000).optional(), constraints: z.array(z.string().trim().min(1).max(500)).max(20).default([]) }).strict();
export const DiagnoseBugInputSchema = z.object({ symptom: boundedText, expectedBehavior: z.string().trim().max(2_000).optional(), observedBehavior: z.string().trim().max(2_000).optional(), errorOrLog: z.string().trim().max(4_000).optional(), affectedArea: z.string().trim().max(500).optional() }).strict();
const symbolOrWorkspacePath = boundedText.refine((value) => !/[\\/]/.test(value) || isSafeWorkspaceRelativePath(value), 'File path must stay within the workspace.');
export const GetChangeImpactInputSchema = z.object({ symbolOrFile: symbolOrWorkspacePath, proposedChange: boundedText }).strict();

export const EvidenceReferenceSchema: z.ZodType<EvidenceReference> = z.object({ path: workspacePath, startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional(), symbolId: z.string().max(500).optional(), evidenceType: z.enum(['source', 'test', 'documentation', 'architecture', 'history', 'dependency']) }).strict();
export const McpResponseEnvelopeSchema = z.object({ summary: z.string().max(20_000), evidence: z.array(EvidenceReferenceSchema).max(500), constraints: z.array(z.string().max(4_000)).max(100), nextBestActions: z.array(z.string().max(4_000)).max(100), data: z.record(z.string().max(256), z.unknown()) }).strict().refine((value) => {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') <= 256 * 1024; } catch { return false; }
}, 'MCP response exceeds the size limit.');
export const McpToolResponseSchema = McpResponseEnvelopeSchema;
export const LatestContextPackPreviewSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string().datetime(),
  requestId: z.string().min(1).max(64).optional(),
  executionId: z.string().min(1).max(64).optional(),
  protocolRequestId: z.string().min(1).max(64).optional(),
  serverSessionId: z.string().min(1).max(64).optional(),
  summary: z.string().max(2_000),
  content: z.string().max(100_000),
  intent: z.enum(['understand_project', 'plan_feature', 'implement_feature', 'diagnose_bug', 'refactor', 'write_tests', 'review_change', 'general_question']),
  estimatedTokens: z.number().int().nonnegative(),
  previewExcerptTokens: z.number().int().nonnegative().optional(),
  responseBytes: z.number().int().nonnegative().optional(),
  returnedTokens: z.number().int().nonnegative().optional(),
  estimator: z.string().max(100).optional(),
  indexRevision: z.string().max(128).optional(),
  evidence: z.array(EvidenceReferenceSchema).max(100)
}).strict();
export type LatestContextPackPreview = z.infer<typeof LatestContextPackPreviewSchema>;
export const LatestToolResponsePreviewSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string().datetime(),
  requestId: z.string().min(1).max(64).optional(),
  executionId: z.string().min(1).max(64).optional(),
  protocolRequestId: z.string().min(1).max(64).optional(),
  serverSessionId: z.string().min(1).max(64).optional(),
  toolName: z.enum(['search_code', 'get_symbol_graph', 'get_architecture_rules', 'find_reusable_components', 'find_similar_implementations', 'find_test_evidence', 'understand_project', 'plan_feature', 'diagnose_bug', 'get_change_impact']),
  summary: z.string().max(2_000),
  responseBytes: z.number().int().nonnegative().optional(),
  estimatedTokens: z.number().int().nonnegative().optional(),
  estimator: z.string().max(100).optional(),
  resultCount: z.number().int().nonnegative(),
  indexRevision: z.string().max(128).optional(),
  truncated: z.boolean(),
  evidence: z.array(EvidenceReferenceSchema).max(100)
}).strict();
export type LatestToolResponsePreview = z.infer<typeof LatestToolResponsePreviewSchema>;

export const ToolInputSchemas = {
  search_code: SearchCodeInputSchema,
  get_symbol_graph: GetSymbolGraphInputSchema,
  get_architecture_rules: GetArchitectureRulesInputSchema,
  find_reusable_components: FindReusableComponentsInputSchema,
  find_similar_implementations: FindSimilarImplementationsInputSchema,
  find_test_evidence: FindTestEvidenceInputSchema,
  understand_project: UnderstandProjectInputSchema,
  plan_feature: PlanFeatureInputSchema,
  diagnose_bug: DiagnoseBugInputSchema,
  get_change_impact: GetChangeImpactInputSchema
} as const;
export type SearchCodeInput = z.infer<typeof SearchCodeInputSchema>;
export type GetSymbolGraphInput = z.infer<typeof GetSymbolGraphInputSchema>;
export type GetArchitectureRulesInput = z.infer<typeof GetArchitectureRulesInputSchema>;
export type FindReusableComponentsInput = z.infer<typeof FindReusableComponentsInputSchema>;
export type FindSimilarImplementationsInput = z.infer<typeof FindSimilarImplementationsInputSchema>;
export type FindTestEvidenceInput = z.infer<typeof FindTestEvidenceInputSchema>;
export type UnderstandProjectInput = z.infer<typeof UnderstandProjectInputSchema>;
export type PlanFeatureInput = z.infer<typeof PlanFeatureInputSchema>;
export type DiagnoseBugInput = z.infer<typeof DiagnoseBugInputSchema>;
export type GetChangeImpactInput = z.infer<typeof GetChangeImpactInputSchema>;
export type McpResponseEnvelope = z.infer<typeof McpResponseEnvelopeSchema>;

export const McpToolRequestSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('search_code'), arguments: SearchCodeInputSchema }).strict(),
  z.object({ tool: z.literal('get_symbol_graph'), arguments: GetSymbolGraphInputSchema }).strict(),
  z.object({ tool: z.literal('get_architecture_rules'), arguments: GetArchitectureRulesInputSchema }).strict(),
  z.object({ tool: z.literal('find_reusable_components'), arguments: FindReusableComponentsInputSchema }).strict(),
  z.object({ tool: z.literal('find_similar_implementations'), arguments: FindSimilarImplementationsInputSchema }).strict(),
  z.object({ tool: z.literal('find_test_evidence'), arguments: FindTestEvidenceInputSchema }).strict(),
  z.object({ tool: z.literal('understand_project'), arguments: UnderstandProjectInputSchema }).strict(),
  z.object({ tool: z.literal('plan_feature'), arguments: PlanFeatureInputSchema }).strict(),
  z.object({ tool: z.literal('diagnose_bug'), arguments: DiagnoseBugInputSchema }).strict(),
  z.object({ tool: z.literal('get_change_impact'), arguments: GetChangeImpactInputSchema }).strict()
]);

export const FileRecordSchema: z.ZodType<FileRecord> = z.object({
  path: z.string().min(1), absolutePath: z.string().min(1), workspaceRelativePath: z.string().min(1), fileName: z.string().min(1), extension: z.string(), languageId: z.string().min(1), contentHash: z.string().min(1), sizeBytes: z.number().int().nonnegative(), lastModifiedAt: z.string().datetime(), indexedAt: z.string().datetime(), isGenerated: z.boolean(), gitStatus: z.enum(['untracked', 'modified', 'added', 'deleted', 'renamed', 'copied', 'conflicted', 'ignored', 'clean']).optional()
}).strict();
