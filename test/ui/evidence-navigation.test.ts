import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getEvidenceLineRange, resolveWorkspaceEvidencePath } from '../../src/ui/evidence-navigation';
import type { EvidenceReference } from '../../src/types';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('evidence navigation safety', () => {
  it('resolves a canonical file inside the workspace and rejects traversal or sensitive paths', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-evidence-'));
    roots.push(root);
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'src', 'service.ts'), 'export function run() {}\n');

    const evidence: EvidenceReference = { path: 'src/service.ts', startLine: 1, evidenceType: 'source' };
    expect(await resolveWorkspaceEvidencePath(root, evidence)).toBe(await fs.realpath(path.join(root, 'src', 'service.ts')));
    await expect(resolveWorkspaceEvidencePath(root, { ...evidence, path: '../outside.ts' })).rejects.toThrow('safe workspace file');
    await expect(resolveWorkspaceEvidencePath(root, { ...evidence, path: '.env' })).rejects.toThrow('safe workspace file');
  });

  it('validates evidence line ranges against the current document length', () => {
    const evidence: EvidenceReference = { path: 'src/service.ts', startLine: 2, endLine: 3, evidenceType: 'source' };
    expect(getEvidenceLineRange(evidence, 3)).toEqual({ startLine: 1, endLine: 2 });
    expect(() => getEvidenceLineRange(evidence, 2)).toThrow('outside the current file');
    expect(() => getEvidenceLineRange({ ...evidence, endLine: 1 }, 3)).toThrow('line range is invalid');
  });

  it('rejects evidence reached through a directory symlink that escapes the workspace', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-evidence-root-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-evidence-outside-'));
    roots.push(root, outside);
    await fs.writeFile(path.join(outside, 'secret.ts'), 'export const secret = true;');
    await fs.symlink(outside, path.join(root, 'linked'), 'junction');

    await expect(resolveWorkspaceEvidencePath(root, {
      path: 'linked/secret.ts',
      evidenceType: 'source'
    })).rejects.toThrow('does not resolve to a workspace file');
  });
});
