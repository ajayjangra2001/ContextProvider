import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { throwIfCancellationRequested, type CancellationTokenLike } from './cancellation';

export interface FileDigest {
  readonly sha256: string;
  /** At most the requested prefix length, for bounded binary-content detection. */
  readonly sample: Buffer;
}

/** Returns a stable lowercase SHA-256 digest for text or bytes. */
export function hashContent(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Streams a file through SHA-256 without retaining its full contents in memory. */
export async function hashFile(path: string, token?: CancellationTokenLike, sampleBytes = 8_192): Promise<FileDigest> {
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  return hashReadable(stream, token, sampleBytes);
}

async function hashReadable(stream: ReadStream, token: CancellationTokenLike | undefined, sampleBytes: number): Promise<FileDigest> {
  const hash = createHash('sha256');
  const sampleChunks: Buffer[] = [];
  let sampleLength = 0;
  try {
    for await (const chunk of stream) {
      if (token) throwIfCancellationRequested(token);
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      hash.update(bytes);
      if (sampleLength < sampleBytes) {
        const sample = bytes.subarray(0, sampleBytes - sampleLength);
        sampleChunks.push(sample);
        sampleLength += sample.length;
      }
    }
    if (token) throwIfCancellationRequested(token);
    return { sha256: hash.digest('hex'), sample: Buffer.concat(sampleChunks, sampleLength) };
  } catch (error) {
    stream.destroy();
    throw error;
  }
}
