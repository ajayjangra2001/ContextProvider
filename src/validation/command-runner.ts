import { spawn } from 'node:child_process';

export interface CommandRunOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface CommandRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly spawnError?: string;
}

export interface CommandRunner { run(options: CommandRunOptions): Promise<CommandRunResult>; }

/** Runs a local executable directly without a shell and bounds time and captured output. */
export class NodeCommandRunner implements CommandRunner {
  public run(options: CommandRunOptions): Promise<CommandRunResult> {
    if (options.signal?.aborted) return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true });
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let cancelled = false;
      let spawnError: string | undefined;
      const child = spawn(options.command, [...options.args], { cwd: options.cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const appendBounded = (current: string, chunk: Buffer): string => current.length >= 256_000 ? current : `${current}${chunk.toString('utf8')}`.slice(0, 256_000);
      child.stdout.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
      child.stderr.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });
      child.on('error', (error: Error) => { spawnError = error.message; });
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, Math.max(1, options.timeoutMs));
      const abort = (): void => { cancelled = true; child.kill(); };
      options.signal?.addEventListener('abort', abort, { once: true });
      child.on('close', (exitCode: number | null) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        resolve({ exitCode, stdout, stderr, timedOut, cancelled, ...(spawnError ? { spawnError } : {}) });
      });
    });
  }
}
