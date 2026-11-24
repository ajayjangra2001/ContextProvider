import * as fs from 'node:fs/promises';
import type { EvidenceReference } from '../types';
import { isPathWithinRoot, isSafeWorkspaceRelativePath, isSensitiveWorkspacePath, normalizePath, resolveWorkspacePath } from '../utils/paths';

export async function resolveWorkspaceEvidencePath(workspaceRoot: string, evidence: EvidenceReference): Promise<string> {
  if (!isSafeWorkspaceRelativePath(evidence.path) || isSensitiveWorkspacePath(evidence.path)) {
    throw new Error('This evidence path is not a safe workspace file.');
  }
  const target = resolveWorkspacePath(workspaceRoot, normalizePath(evidence.path));
  if (!target) throw new Error('This evidence path is outside the workspace.');
  const canonicalRoot = await fs.realpath(workspaceRoot);
  const canonicalTarget = await fs.realpath(target);
  if (!isPathWithinRoot(canonicalTarget, canonicalRoot) || !(await fs.stat(canonicalTarget)).isFile()) {
    throw new Error('This evidence path does not resolve to a workspace file.');
  }
  return canonicalTarget;
}

export function getEvidenceLineRange(evidence: EvidenceReference, lineCount: number): { readonly startLine: number; readonly endLine: number } {
  if (!Number.isSafeInteger(lineCount) || lineCount < 1) throw new Error('The evidence file has no navigable lines.');
  const requestedStart = evidence.startLine ?? 1;
  const requestedEnd = evidence.endLine ?? requestedStart;
  if (!Number.isSafeInteger(requestedStart) || !Number.isSafeInteger(requestedEnd) || requestedStart < 1 || requestedEnd < requestedStart) {
    throw new Error('The evidence line range is invalid.');
  }
  if (requestedEnd > lineCount) throw new Error('The evidence line range is outside the current file.');
  return { startLine: requestedStart - 1, endLine: requestedEnd - 1 };
}
