import type { IntentType } from '../types';
import { DEFAULT_TOKEN_BUDGET, INTENT_TOKEN_BUDGETS } from '../constants';
import { estimateTokens } from '../utils/tokens';
import type { McpResponseEnvelope } from './tool-schemas';

export const RESPONSE_TOKEN_ESTIMATOR = 'unicode-codepoints-div-4/v1';

export interface BudgetedMcpResponse {
  readonly response: McpResponseEnvelope;
  readonly responseBytes: number;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}

export function fitMcpResponseToBudget(
  requestId: string | number,
  toolName: string,
  response: McpResponseEnvelope,
  isError = false
): BudgetedMcpResponse {
  const budget = responseTokenBudget(toolName);
  let candidate = structuredClone(response);
  let truncated = candidate.data.truncated === true;
  const measure = (): { bytes: number; tokens: number } => {
    const serialized = JSON.stringify({ jsonrpc: '2.0', id: requestId, result: toolResult(candidate, isError) });
    return { bytes: Buffer.byteLength(serialized, 'utf8'), tokens: estimateTokens(serialized) };
  };
  let measured = measure();
  if (measured.tokens <= budget) return { response: candidate, responseBytes: measured.bytes, estimatedTokens: measured.tokens, truncated };

  const omittedFields = new Set<string>();
  const compactedValue = toolName === 'understand_project'
    ? compactArchitectureData(candidate.data, omittedFields)
    : compactData(candidate.data, '', omittedFields);
  const compacted = isRecord(compactedValue) ? compactedValue : {};
  candidate = withTruncation(candidate, compacted, omittedFields, 0);
  truncated = true;
  measured = measure();

  while (measured.tokens > budget && candidate.evidence.length > 4) {
    const omitted = candidate.evidence.length - 4;
    candidate = withTruncation({ ...candidate, evidence: candidate.evidence.slice(0, 4) }, candidate.data, omittedFields, omitted);
    measured = measure();
  }
  if (measured.tokens > budget && candidate.nextBestActions.length > 1) {
    candidate = { ...candidate, nextBestActions: candidate.nextBestActions.slice(0, 1) };
    measured = measure();
  }
  if (measured.tokens > budget) {
    const originalConstraints = candidate.constraints;
    const retained = originalConstraints.slice(0, 6).map((constraint) => constraint.slice(0, 200));
    const omittedConstraints = originalConstraints.length - retained.length
      + originalConstraints.slice(0, retained.length).filter((constraint) => constraint.length > 200).length;
    const constraints = omittedConstraints
      ? [...retained, `${omittedConstraints} additional or longer constraints omitted by the response budget; request focused architecture rules.`]
      : retained;
    const minimalData: Record<string, unknown> = {
      truncated: true,
      truncation: { reason: 'response-token-budget', omittedFields: [...omittedFields].slice(0, 12), omittedConstraints },
      followUpOptions: ['Narrow the query or select a specific path.', 'Request the relevant evidence with a follow-up tool call.']
    };
    if (toolName === 'understand_project') {
      minimalData.architectureQualifications = compactArchitectureQualifications(response.data);
    }
    candidate = {
      summary: 'Response details were reduced to fit the configured model-visible token budget.',
      evidence: candidate.evidence.slice(0, 2),
      constraints,
      nextBestActions: ['Narrow the request to retrieve the omitted details.'],
      data: minimalData
    };
    measured = measure();
    while (measured.tokens > budget && candidate.evidence.length > 0) {
      candidate = { ...candidate, evidence: candidate.evidence.slice(0, -1) };
      measured = measure();
    }
    if (measured.tokens > budget) {
      candidate = {
        summary: 'Response reduced to fit the configured model-visible token budget.',
        evidence: [],
        constraints: omittedConstraints ? [`${omittedConstraints} constraints were omitted; request focused architecture rules.`] : [],
        nextBestActions: ['Narrow the request and retry.'],
        data: {
          truncated: true,
          truncation: { reason: 'response-token-budget', omittedFields: [...omittedFields].slice(0, 12) },
          ...(toolName === 'understand_project' ? { architectureQualifications: compactArchitectureQualifications(response.data) } : {})
        }
      };
      measured = measure();
    }
  }
  return { response: candidate, responseBytes: measured.bytes, estimatedTokens: measured.tokens, truncated: true };
}

function compactArchitectureData(value: Record<string, unknown>, omittedFields: Set<string>): unknown {
  const compacted = compactData(value, '', omittedFields);
  if (!isRecord(compacted) || !isRecord(compacted.architectureBrief)) return compacted;
  const brief = compacted.architectureBrief;
  const codeObserved = isRecord(brief.codeObserved) ? brief.codeObserved : {};
  const orderedCodeObserved: Record<string, unknown> = {};
  if ('dotnetProjectCoverage' in codeObserved) orderedCodeObserved.dotnetProjectCoverage = codeObserved.dotnetProjectCoverage;
  for (const [key, item] of Object.entries(codeObserved)) {
    if (key !== 'dotnetProjectCoverage') orderedCodeObserved[key] = item;
  }
  const orderedBrief: Record<string, unknown> = { codeObserved: orderedCodeObserved };
  for (const key of ['unknowns', 'claimClassification', 'inferred', 'documentationDescribed']) {
    if (key in brief) orderedBrief[key] = brief[key];
  }
  for (const [key, item] of Object.entries(brief)) {
    if (!['codeObserved', 'unknowns', 'claimClassification', 'inferred', 'documentationDescribed'].includes(key)) {
      orderedBrief[key] = item;
    }
  }
  return { ...compacted, architectureBrief: orderedBrief };
}

function compactArchitectureQualifications(value: Record<string, unknown>): Record<string, unknown> {
  const brief = isRecord(value.architectureBrief) ? value.architectureBrief : {};
  const codeObserved = isRecord(brief.codeObserved) ? brief.codeObserved : {};
  const coverage = isRecord(codeObserved.dotnetProjectCoverage) ? codeObserved.dotnetProjectCoverage : {};
  const hosts = Array.isArray(coverage.hostObservations) ? coverage.hostObservations : [];
  const hostRoles = [...new Set(hosts.flatMap((host) => isRecord(host) && typeof host.role === 'string' ? [host.role] : []))].slice(0, 4);
  return {
    projectCoverage: typeof coverage.projectCoverage === 'string' ? coverage.projectCoverage : 'unknown',
    entryPointCoverage: typeof coverage.entryPointCoverage === 'string' ? coverage.entryPointCoverage : 'unknown',
    observedVerifiedEntryPointCount: typeof coverage.observedVerifiedEntryPointCount === 'number' ? coverage.observedVerifiedEntryPointCount : null,
    observedCandidateEntryPointCount: typeof coverage.observedCandidateEntryPointCount === 'number' ? coverage.observedCandidateEntryPointCount : null,
    primaryApplicationHost: isRecord(coverage.primaryApplicationHost)
      ? {
        status: typeof coverage.primaryApplicationHost.status === 'string' ? coverage.primaryApplicationHost.status : 'unknown',
        explanation: typeof coverage.primaryApplicationHost.explanation === 'string' ? coverage.primaryApplicationHost.explanation : 'Not established.'
      }
      : { status: 'unknown', explanation: 'Not established from available evidence.' },
    observedHostRoles: hostRoles,
    unknowns: Array.isArray(brief.unknowns)
      ? brief.unknowns.filter((item): item is string => typeof item === 'string').slice(0, 8)
      : ['Architecture details were omitted by the response budget.'],
    claimClassification: isRecord(brief.claimClassification) ? brief.claimClassification : {
      codeObserved: 'Current implementation claims require direct evidence.',
      documentationDescribed: 'Documentation describes intent, not runtime enforcement.',
      inferred: 'Inferences are not verified implementation claims.',
      unverified: 'Unresolved relationships remain unknown.'
    }
  };
}

export function toolResult(response: McpResponseEnvelope, isError = false): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: response.summary }],
    structuredContent: response,
    isError
  };
}

export function resultCount(response: McpResponseEnvelope): number {
  const data = response.data;
  for (const key of ['results', 'tests', 'rules', 'symbols', 'files', 'calls', 'dependencies', 'flow']) {
    const value = data[key];
    if (Array.isArray(value)) return value.length;
  }
  return response.evidence.length;
}

function responseTokenBudget(toolName: string): number {
  const intent: IntentType = toolName === 'understand_project' ? 'understand_project'
    : toolName === 'plan_feature' ? 'plan_feature'
    : toolName === 'diagnose_bug' ? 'diagnose_bug'
    : toolName === 'find_test_evidence' ? 'write_tests'
    : toolName === 'get_change_impact' || toolName === 'get_symbol_graph' ? 'review_change'
    : toolName === 'find_reusable_components' || toolName === 'find_similar_implementations' || toolName === 'get_architecture_rules' ? 'plan_feature'
    : 'general_question';
  return INTENT_TOKEN_BUDGETS[intent] ?? DEFAULT_TOKEN_BUDGET;
}

function compactData(
  value: unknown,
  field: string,
  omittedFields: Set<string>,
  depth = 0
): unknown {
  if (typeof value === 'string') {
    const limit = field === 'context' || field === 'excerpt' ? 1_200 : 1_600;
    if (value.length <= limit) return value;
    omittedFields.add(field || 'text');
    return `${value.slice(0, limit).replace(/\s+\S*$/, '')}\n[truncated; use a follow-up request for the remaining detail]`;
  }
  if (Array.isArray(value)) {
    const limit = field === 'results' || field === 'observedCallFlows' || field === 'dependencyBoundaries' ? 8 : 10;
    if (value.length > limit) omittedFields.add(field || 'array');
    return value.slice(0, limit).map((item) => compactData(item, field, omittedFields, depth + 1));
  }
  if (isRecord(value)) {
    if (depth > 8) {
      omittedFields.add(field || 'nested-data');
      return '[nested data omitted; use a focused follow-up]';
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'absolutePath' || key === 'contentHash' || key === 'indexedAt' || key === 'lastModifiedAt'
        || key === 'decorators' || key === 'dependencies' || key === 'testRelationships' || key === 'containerId') {
        omittedFields.add(key);
        continue;
      }
      result[key] = compactData(item, key, omittedFields, depth + 1);
    }
    return result;
  }
  return value;
}

function withTruncation(
  response: McpResponseEnvelope,
  data: Record<string, unknown>,
  omittedFields: Set<string>,
  omittedEvidence: number
): McpResponseEnvelope {
  const followUpOptions = ['Narrow the query or select a specific path.', 'Request the relevant evidence with a follow-up tool call.'];
  return {
    ...response,
    nextBestActions: [...new Set([...response.nextBestActions.slice(0, 2), ...followUpOptions])].slice(0, 4),
    data: {
      ...data,
      truncated: true,
      truncation: {
        reason: 'response-token-budget',
        omittedFields: [...omittedFields].slice(0, 12),
        ...(omittedEvidence > 0 ? { omittedEvidence } : {})
      },
      followUpOptions
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
