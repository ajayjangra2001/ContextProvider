import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;

export async function writeLatestPreview(filePath: string, preview: Readonly<Record<string, unknown>>): Promise<boolean> {
  const generatedAt = typeof preview.generatedAt === 'string' ? Date.parse(preview.generatedAt) : Number.NaN;
  if (!Number.isFinite(generatedAt)) throw new Error('Latest preview requires a valid generation timestamp.');
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lock: Awaited<ReturnType<typeof fs.open>> | undefined;
  while (!lock) {
    try { lock = await fs.open(lockPath, 'wx'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - (await fs.stat(lockPath)).mtimeMs > STALE_LOCK_MS) await fs.rm(lockPath, { force: true });
      } catch { /* another writer released the lock */ }
      if (Date.now() >= deadline) throw new Error('Timed out waiting to update the latest local preview.');
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  try {
    const existing = await readGeneratedAt(filePath);
    if (existing !== undefined && existing >= generatedAt) return false;
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(preview)}\n`, { encoding: 'utf8', flag: 'wx' });
      await fs.rename(temporary, filePath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return true;
  } finally {
    await lock.close();
    await fs.rm(lockPath, { force: true });
  }
}

async function readGeneratedAt(filePath: string): Promise<number | undefined> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
    if (typeof value !== 'object' || value === null || !('generatedAt' in value) || typeof value.generatedAt !== 'string') return undefined;
    const parsed = Date.parse(value.generatedAt);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
