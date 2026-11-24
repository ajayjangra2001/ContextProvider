import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isPathWithinRoot, resolveWorkspacePath } from '../utils/paths';
import { redactSecrets } from '../utils/redaction';

const MAX_EXCERPT_SCAN_BYTES = 256 * 1024;
const MAX_EXCERPT_LINE_CHARS = 1_000;

export async function readLineExcerpt(
  workspaceRoot: string,
  relativePath: string,
  startLine: number,
  lineCount = 3,
  signal?: AbortSignal
): Promise<string | undefined> {
  throwIfAborted(signal);
  const absolutePath = await resolveExistingWorkspaceFile(workspaceRoot, relativePath);
  if (!absolutePath) return undefined;
  const fileStat = await stat(absolutePath);
  if (!fileStat.isFile()) return undefined;
  const firstLine = Number.isSafeInteger(startLine) ? Math.max(1, startLine) : 1;
  const lastLine = firstLine + Math.max(0, Math.min(5, lineCount) - 1);
  const lines: string[] = [];
  let currentLine = 1;
  let pending = '';
  let scannedBytes = 0;
  const stream = createReadStream(absolutePath, { encoding: 'utf8', highWaterMark: 4_096, ...(signal ? { signal } : {}) });
  try {
    for await (const chunk of stream) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      scannedBytes += Buffer.byteLength(text, 'utf8');
      const pieces = `${pending}${text}`.split(/\r?\n/);
      pending = pieces.pop() ?? '';
      for (const piece of pieces) {
        if (currentLine >= firstLine && currentLine <= lastLine) lines.push(piece.slice(0, MAX_EXCERPT_LINE_CHARS));
        currentLine += 1;
        if (currentLine > lastLine) {
          stream.destroy();
          return formatExcerpt(lines);
        }
      }
      if (scannedBytes >= MAX_EXCERPT_SCAN_BYTES) break;
    }
    if (currentLine >= firstLine && currentLine <= lastLine && pending) lines.push(pending.slice(0, MAX_EXCERPT_LINE_CHARS));
    throwIfAborted(signal);
    return formatExcerpt(lines);
  } finally {
    stream.destroy();
  }
}

export async function readBoundedWorkspaceText(
  workspaceRoot: string,
  relativePath: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string | undefined> {
  throwIfAborted(signal);
  const absolutePath = await resolveExistingWorkspaceFile(workspaceRoot, relativePath);
  if (!absolutePath) return undefined;
  const fileStat = await stat(absolutePath);
  if (!fileStat.isFile() || fileStat.size > maxBytes) return undefined;
  return readFile(absolutePath, { encoding: 'utf8', ...(signal ? { signal } : {}) });
}

export async function workspaceFileExists(workspaceRoot: string, relativePath: string, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  const absolutePath = await resolveExistingWorkspaceFile(workspaceRoot, relativePath);
  if (!absolutePath) return false;
  try { return (await stat(absolutePath)).isFile(); }
  catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function resolveExistingWorkspaceFile(workspaceRoot: string, relativePath: string): Promise<string | undefined> {
  const target = resolveWorkspacePath(workspaceRoot, relativePath);
  if (!target) return undefined;
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(workspaceRoot), realpath(target)]);
    return isPathWithinRoot(realTarget, realRoot) ? realTarget : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function formatExcerpt(lines: readonly string[]): string | undefined {
  const excerpt = redactSecrets(lines.join('\n')).trim();
  return excerpt ? excerpt.slice(0, 3_000) : undefined;
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled.');
}
