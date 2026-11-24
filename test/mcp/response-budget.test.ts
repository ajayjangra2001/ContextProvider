import { describe, expect, it } from 'vitest';
import { fitMcpResponseToBudget, toolResult } from '../../src/mcp/response-budget';
import { McpResponseEnvelopeSchema, type McpResponseEnvelope } from '../../src/mcp/tool-schemas';

describe('MCP response budget', () => {
  it('budgets the complete serialized response and keeps structured output valid', () => {
    const response: McpResponseEnvelope = {
      summary: 'Large fixture response.',
      evidence: Array.from({ length: 100 }, (_, index) => ({ path: `src/file-${index}.ts`, evidenceType: 'source' as const })),
      constraints: ['Preserve the public interface.', 'Keep processing local.'],
      nextBestActions: ['Inspect a selected result.', 'Narrow by path.'],
      data: {
        results: Array.from({ length: 100 }, (_, index) => ({
          path: `src/file-${index}.ts`,
          excerpt: 'A'.repeat(1_500),
          nested: { record: { value: 'B'.repeat(1_000) } }
        }))
      }
    };

    const fitted = fitMcpResponseToBudget('budget-test', 'search_code', response);
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 'budget-test', result: toolResult(fitted.response) });
    expect(fitted.truncated).toBe(true);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(3_000);
    expect(fitted.responseBytes).toBe(Buffer.byteLength(rpc, 'utf8'));
    expect(fitted.response.data).toHaveProperty('truncation');
    expect(McpResponseEnvelopeSchema.safeParse(fitted.response).success).toBe(true);
  });

  it('keeps content text compact instead of repeating structured JSON', () => {
    const response: McpResponseEnvelope = {
      summary: 'Compact summary.',
      evidence: [],
      constraints: [],
      nextBestActions: [],
      data: { context: 'One context block.' }
    };
    const result = toolResult(response);
    expect(result.content).toEqual([{ type: 'text', text: response.summary }]);
    expect(JSON.stringify(result.content)).not.toContain(JSON.stringify(response));
  });

  it('preserves bounded nested architecture coverage as valid structured output', () => {
    const response: McpResponseEnvelope = {
      summary: 'Architecture coverage is partial.',
      evidence: [],
      constraints: ['Documentation describes intent, not runtime enforcement.'],
      nextBestActions: ['Inspect a selected project.'],
      data: {
        architectureBrief: {
          codeObserved: {
            dotnetProjectCoverage: {
              status: 'partial',
              discoveredProjects: Array.from({ length: 60 }, (_, index) => ({
                path: `src/Project${index}/Project${index}.csproj`,
                references: Array.from({ length: 12 }, (_, referenceIndex) => ({
                  path: `src/Project${index}/LongDependency${referenceIndex}.csproj`,
                  evidenceIndex: index
                })),
                analysis: 'indexed C# analysis present'
              }))
            }
          },
          unknowns: ['Repository-wide project coverage is unknown.']
        }
      }
    };
    const fitted = fitMcpResponseToBudget('architecture-budget', 'understand_project', response);
    const structured = McpResponseEnvelopeSchema.parse(fitted.response);
    const brief = structured.data.architectureBrief as {
      codeObserved: { dotnetProjectCoverage: { status: string; discoveredProjects: unknown[] } };
      unknowns: string[];
    };
    expect(fitted.truncated).toBe(true);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(4_000);
    expect(brief.codeObserved.dotnetProjectCoverage.status).toBe('partial');
    expect(brief.codeObserved.dotnetProjectCoverage.discoveredProjects.length).toBeGreaterThan(0);
    expect(brief.unknowns).toContain('Repository-wide project coverage is unknown.');
  });

  it('preserves architecture qualifications when the full response needs the minimal budget fallback', () => {
    const response: McpResponseEnvelope = {
      summary: `Architecture details. ${'x'.repeat(18_000)}`,
      evidence: [{ path: 'src/Program.cs', startLine: 4, evidenceType: 'source' }],
      constraints: ['Documentation describes intent and does not establish runtime enforcement.'],
      nextBestActions: ['Inspect a selected host.'],
      data: {
        architectureBrief: {
          codeObserved: {
            dotnetProjectCoverage: {
              status: 'partial',
              projectCoverage: 'partial: some project metadata is missing',
              entryPointCoverage: 'Bounded observation; not repository-wide completeness.',
              observedVerifiedEntryPointCount: 1,
              observedCandidateEntryPointCount: 2,
              primaryApplicationHost: { status: 'not-established', explanation: 'No launch configuration identifies a primary host.' },
              hostObservations: [{ role: 'health-endpoint-host' }]
            }
          },
          unknowns: ['Excluded project metadata cannot be distinguished from unsupported layouts.'],
          claimClassification: {
            codeObserved: 'Current source evidence only.',
            documentationDescribed: 'Documentation states intent, not runtime enforcement.',
            inferred: 'Inferred claims are not verified.',
            unverified: 'Unresolved relationships remain unknown.'
          }
        }
      }
    };

    const fitted = fitMcpResponseToBudget('architecture-fallback', 'understand_project', response);
    const structured = McpResponseEnvelopeSchema.parse(fitted.response);
    const qualifications = structured.data.architectureQualifications as {
      projectCoverage: string;
      observedVerifiedEntryPointCount: number;
      observedCandidateEntryPointCount: number;
      primaryApplicationHost: { status: string };
      observedHostRoles: string[];
      unknowns: string[];
      claimClassification: { documentationDescribed: string };
    };
    expect(fitted.truncated).toBe(true);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(4_000);
    expect(qualifications).toMatchObject({
      projectCoverage: 'partial: some project metadata is missing',
      observedVerifiedEntryPointCount: 1,
      observedCandidateEntryPointCount: 2,
      primaryApplicationHost: { status: 'not-established' },
      observedHostRoles: ['health-endpoint-host'],
      unknowns: ['Excluded project metadata cannot be distinguished from unsupported layouts.']
    });
    expect(qualifications.claimClassification.documentationDescribed).toContain('not runtime enforcement');
    expect(McpResponseEnvelopeSchema.safeParse(fitted.response).success).toBe(true);
  });
});
