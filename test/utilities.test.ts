import { describe, expect, it } from 'vitest';
import { FileRecordSchema, McpToolRequestSchema, McpToolResponseSchema } from '../src/mcp/tool-schemas';
import { AnalysisError, ContextProviderError, PermissionDeniedError } from '../src/utils/errors';
import { hashContent } from '../src/utils/hash';
import { isPathWithinRoot, isSafeWorkspaceRelativePath, matchesWorkspacePath, normalizePath, resolveWorkspacePath } from '../src/utils/paths';
import { redactSecrets, redactSecretsInValue } from '../src/utils/redaction';
import { estimateTokens, fitsTokenBudget } from '../src/utils/tokens';

describe('token estimation', () => {
  it('uses a stable four-code-point approximation', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('😀😀😀😀')).toBe(1);
    expect(fitsTokenBudget('abcd', 1)).toBe(true);
    expect(fitsTokenBudget('abcde', 1)).toBe(false);
  });
});

describe('structured errors', () => {
  it('creates typed errors with stable codes and causes', () => {
    const cause = new Error('underlying');
    const error = new AnalysisError('Could not analyze document', { cause, retryable: true });
    expect(error).toBeInstanceOf(ContextProviderError);
    expect(error.name).toBe('AnalysisError');
    expect(error.code).toBe('ANALYSIS_FAILED');
    expect(error.cause).toBe(cause);
    expect(error.retryable).toBe(true);
  });

  it('defaults permission errors to a safe message', () => {
    expect(new PermissionDeniedError().code).toBe('PERMISSION_DENIED');
  });
});

describe('path normalization', () => {
  it('normalizes separators and dot segments platform-independently', () => {
    expect(normalizePath('src\\features\\..\\index.ts')).toBe('src/index.ts');
    expect(normalizePath('./src//index.ts')).toBe('src/index.ts');
    expect(normalizePath('C:\\repo\\src\\..\\main.cs')).toBe('C:/repo/main.cs');
  });

  it('checks root boundaries without matching similarly prefixed siblings', () => {
    expect(isPathWithinRoot('repo/src/main.ts', 'repo')).toBe(true);
    expect(isPathWithinRoot('repository/main.ts', 'repo')).toBe(false);
    expect(matchesWorkspacePath('src/cache/store.ts', 'src/cache')).toBe(true);
    expect(matchesWorkspacePath('src/cache-old/store.ts', 'src/cache')).toBe(false);
    expect(isSafeWorkspaceRelativePath('../secrets.txt')).toBe(false);
    expect(isSafeWorkspaceRelativePath('C:\\outside\\secret.txt')).toBe(false);
    expect(isSafeWorkspaceRelativePath('src/__proto__/polluted.ts')).toBe(false);
    expect(resolveWorkspacePath('C:/repo', '../outside')).toBeUndefined();
    expect(resolveWorkspacePath('C:/repo', 'src/main.ts')).toBeTruthy();
  });
});

describe('secret redaction', () => {
  it('redacts common API keys, bearer tokens, JWTs, passwords, and private keys', () => {
    const privateKey = '-----BEGIN PRIVATE KEY-----\nkey-material\n-----END PRIVATE KEY-----';
    const content = `API_KEY=abc123 Bearer token-value password: hunter2 eyJabcdefgh.ijklmnop.qrstuvwx ${privateKey} AKIA1234567890ABCDEF`;
    const redacted = redactSecrets(content);
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('token-value');
    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('key-material');
    expect(redacted).not.toContain('AKIA1234567890ABCDEF');
  });

  it('sanitizes structured output without prototype-sensitive keys', () => {
    const value = JSON.parse('{"summary":"password=secret","__proto__":{"polluted":true}}') as unknown;
    const safe = redactSecretsInValue(value) as Record<string, unknown>;
    expect(safe.summary).toBe('password=[REDACTED]');
    expect(Object.hasOwn(safe, '__proto__')).toBe(false);
  });
});

describe('content hashing', () => {
  it('produces deterministic SHA-256 hex digests', () => {
    expect(hashContent('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashContent('abc')).toBe(hashContent(new TextEncoder().encode('abc')));
  });
});

describe('Zod boundary validation', () => {
  it('accepts well-formed records and rejects invalid values', () => {
    expect(FileRecordSchema.safeParse({
      path: 'src/index.ts', absolutePath: 'C:/repo/src/index.ts', workspaceRelativePath: 'src/index.ts',
      fileName: 'index.ts', extension: '.ts', languageId: 'typescript', contentHash: 'abc', sizeBytes: 3,
      lastModifiedAt: '2026-01-01T00:00:00.000Z', indexedAt: '2026-01-01T00:00:00.000Z', isGenerated: false
    }).success).toBe(true);
    expect(FileRecordSchema.safeParse({ path: '', sizeBytes: -1 }).success).toBe(false);
  });

  it('validates MCP tool request and response unions', () => {
    expect(McpToolRequestSchema.safeParse({ tool: 'search_code', arguments: { query: 'symbol name' } }).success).toBe(true);
    expect(McpToolRequestSchema.safeParse({ tool: 'unknown', arguments: {} }).success).toBe(false);
    expect(McpToolResponseSchema.safeParse({ summary: 'Found matches', evidence: [], constraints: [], nextBestActions: [], data: {} }).success).toBe(true);
  });
});
