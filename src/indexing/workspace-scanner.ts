import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import ignore, { type Ignore } from 'ignore';
import { minimatch } from 'minimatch';
import type * as vscode from 'vscode';
import {
  DEFAULT_EXCLUDED_DIRECTORIES,
  DEFAULT_EXCLUDED_PATTERNS,
  DEFAULT_MAX_FILE_SIZE_KB,
  DEFAULT_MAX_INDEX_FILES,
  DEFAULT_SCAN_BATCH_SIZE,
  MAX_INDEX_FILES,
  MAX_INDEX_FILE_SIZE_KB
} from '../constants';
import type { FileRecord, GitFileStatus } from '../types';
import { hashFile } from '../utils/hash';
import { isSensitiveWorkspacePath, normalizePath, resolveWorkspacePath, isPathWithinRoot } from '../utils/paths';
import { throwIfCancellationRequested, type CancellationTokenLike } from '../utils/cancellation';
import { IndexingError, OperationCancelledError } from '../utils/errors';

const execFileAsync = promisify(execFile);
const BINARY_SAMPLE_BYTES = 8_192;

export interface WorkspaceScannerOptions {
  readonly maxFiles: number;
  readonly maxFileSizeKb: number;
  readonly includePatterns: readonly string[];
  readonly excludePatterns: readonly string[];
  readonly batchSize: number;
  readonly includeLockFiles: boolean;
  readonly onBatch?: (files: readonly ScannedFile[], processedFiles: number) => void;
}

export type ScannerOptions = Partial<WorkspaceScannerOptions>;

export interface ScannedFile extends FileRecord {
  readonly absolutePath: string;
  readonly workspaceRelativePath: string;
  readonly fileName: string;
  readonly extension: string;
}

export interface WorkspaceScanResult {
  readonly files: readonly ScannedFile[];
  readonly processedFiles: number;
  readonly skippedFiles: number;
  readonly truncated: boolean;
}

interface DirectoryTask {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly inheritedIgnoreRules: readonly IgnoreRule[];
}

interface IgnoreRule {
  readonly basePath: string;
  readonly matcher: Ignore;
}

interface GitCommandOutput {
  readonly stdout: string;
}

type ScannerCancellationToken = CancellationTokenLike | vscode.CancellationToken;

interface CancellationEventToken extends CancellationTokenLike {
  onCancellationRequested(listener: () => void): { dispose(): void };
}

/** Scans workspace files into bounded metadata records; source contents are never retained. */
export class WorkspaceScanner {
  private options: WorkspaceScannerOptions;

  public constructor(options: ScannerOptions = {}) {
    this.options = {
      maxFiles: positiveInteger(options.maxFiles, DEFAULT_MAX_INDEX_FILES, MAX_INDEX_FILES),
      maxFileSizeKb: positiveInteger(options.maxFileSizeKb, DEFAULT_MAX_FILE_SIZE_KB, MAX_INDEX_FILE_SIZE_KB),
      includePatterns: validPatterns(options.includePatterns) ?? [],
      excludePatterns: validPatterns(options.excludePatterns) ?? [],
      batchSize: positiveInteger(options.batchSize, DEFAULT_SCAN_BATCH_SIZE, 512),
      includeLockFiles: options.includeLockFiles === true,
      onBatch: options.onBatch
    };
  }

  /** Scans all open VS Code workspace folders using the contributed settings. */
  public async scanWorkspace(token?: ScannerCancellationToken): Promise<WorkspaceScanResult> {
    await this.configureFromWorkspace();
    const vscodeApi = await import('vscode');
    if (!vscodeApi.workspace.isTrusted) throw new IndexingError('Workspace trust is required before indexing files.');
    const folders = vscodeApi.workspace.workspaceFolders ?? [];
    const files: ScannedFile[] = [];
    let skippedFiles = 0;
    let processedFiles = 0;
    let truncated = false;
    for (const folder of folders) {
      throwIfCancellationRequested(token ?? NEVER_CANCELLED);
      const remaining = Math.max(0, this.options.maxFiles - processedFiles);
      if (remaining === 0) {
        truncated = true;
        break;
      }
      const result = await this.scanRoot(folder.uri.fsPath, token, { maxFiles: remaining });
      files.push(...result.files);
      processedFiles += result.processedFiles;
      skippedFiles += result.skippedFiles;
      truncated ||= result.truncated;
    }
    return { files, processedFiles, skippedFiles, truncated };
  }

  /** Loads the contributed filters so the same scanner instance can configure its watcher. */
  public async configureFromWorkspace(): Promise<void> {
    const vscodeApi = await import('vscode');
    const config = vscodeApi.workspace.getConfiguration('contextprovider.indexing');
    this.options = this.withOverrides({
      maxFiles: config.get<number>('maxFiles', DEFAULT_MAX_INDEX_FILES),
      maxFileSizeKb: config.get<number>('maxFileSizeKb', DEFAULT_MAX_FILE_SIZE_KB),
      includePatterns: config.get<string[]>('includePatterns', []),
      excludePatterns: config.get<string[]>('excludePatterns', []),
      includeLockFiles: config.get<boolean>('includeLockFiles', false)
    });
  }

  /** Scans a filesystem root; this entry point also supports fixture-based tests. */
  public async scanRoot(rootPath: string, token?: ScannerCancellationToken, overrides: ScannerOptions = {}): Promise<WorkspaceScanResult> {
    let root: string;
    try { root = await fs.realpath(path.resolve(rootPath)); }
    catch (cause) { throw new IndexingError('Workspace root is not accessible.', { cause }); }
    let rootStat;
    try {
      rootStat = await fs.stat(root);
    } catch (cause) {
      throw new IndexingError(`Workspace root is not accessible: ${root}`, { cause });
    }
    if (!rootStat.isDirectory()) throw new IndexingError(`Workspace root is not a directory: ${root}`);

    const options = this.withOverrides(overrides);
    const files: ScannedFile[] = [];
    let skippedFiles = 0;
    let processedFiles = 0;
    let truncated = false;
    let processedDirectories = 0;
    let sinceYield = 0;
    let batchFiles: ScannedFile[] = [];
    const directories: DirectoryTask[] = [{ absolutePath: root, relativePath: '', inheritedIgnoreRules: [] }];

    try {
      while (directories.length > 0) {
        throwIfCancellationRequested(token ?? NEVER_CANCELLED);
        if (++processedDirectories > 100_000) { truncated = true; break; }
        const directory = directories.pop();
        if (!directory) break;
        if (!await isSafeDirectory(root, directory.absolutePath)) continue;
        const rules = await loadIgnoreRules(directory, token);
        let directoryEntries;
        try {
          directoryEntries = await fs.opendir(directory.absolutePath);
        } catch (cause) {
          if (directory.relativePath === '') throw new IndexingError(`Cannot read workspace root: ${root}`, { cause });
          continue;
        }

        try {
        for await (const entry of directoryEntries) {
          throwIfCancellationRequested(token ?? NEVER_CANCELLED);
          if (entry.isSymbolicLink()) continue;
          const relativePath = joinRelative(directory.relativePath, entry.name);
          const absolutePath = path.join(directory.absolutePath, entry.name);
          const isDirectory = entry.isDirectory();
          if (relativePath.split('/').length > 128) { truncated = true; continue; }
          if (isDefaultExcluded(relativePath, isDirectory, options.includeLockFiles) || matchesAny(relativePath, options.excludePatterns)) continue;
          if (isIgnored(relativePath, isDirectory, rules)) continue;

          if (isDirectory) {
            directories.push({ absolutePath, relativePath, inheritedIgnoreRules: rules });
            continue;
          }
          if (!entry.isFile() || !matchesInclude(relativePath, options.includePatterns)) continue;
          if (processedFiles >= options.maxFiles) {
            truncated = true;
            directories.length = 0;
            break;
          }

          processedFiles += 1;
          sinceYield += 1;
          const record = await collectFileMetadata(root, absolutePath, relativePath, options.maxFileSizeKb, token);
          if (record) {
            files.push(record);
            batchFiles.push(record);
          }
          else skippedFiles += 1;

          if (sinceYield >= options.batchSize) {
            if (batchFiles.length > 0) options.onBatch?.(batchFiles, processedFiles);
            batchFiles = [];
            sinceYield = 0;
            await yieldToEventLoop();
          }
        }
        } finally {
          try {
            await directoryEntries.close();
          } catch (error) {
            if (!isDirectoryClosed(error)) throw error;
          }
        }
      }
      if (sinceYield > 0 && batchFiles.length > 0) options.onBatch?.(batchFiles, processedFiles);
    } catch (error) {
      if (error instanceof OperationCancelledError) throw error;
      if (error instanceof IndexingError) throw error;
      throw new IndexingError('Workspace scan failed.', { cause: error });
    }
    const gitStatuses = await readGitStatuses(root, token);
    const withGitStatus = files.map((file) => {
      const gitStatus = gitStatuses.get(file.workspaceRelativePath);
      return gitStatus ? { ...file, gitStatus } : file;
    });
    return { files: withGitStatus, processedFiles, skippedFiles, truncated };
  }

  /** Exposes the effective filters to watcher adapters. */
  public isPathExcluded(relativePath: string, isDirectory = false): boolean {
    return isDefaultExcluded(relativePath, isDirectory, this.options.includeLockFiles) || matchesAny(relativePath, this.options.excludePatterns) || !matchesInclude(relativePath, this.options.includePatterns);
  }

  /** Applies repository and ContextProvider ignore files to an individual watcher path. */
  public async shouldIncludePath(rootPath: string, relativePath: string): Promise<boolean> {
    const normalized = normalizePath(relativePath).replace(/^\.\//, '');
    if (!resolveWorkspacePath(rootPath, normalized)) return false;
    if (!normalized || normalized.startsWith('../') || this.isPathExcluded(normalized)) return false;
    const absoluteRoot = path.resolve(rootPath);
    const absoluteTarget = path.resolve(absoluteRoot, normalized);
    if (!isPathWithinRoot(normalizePath(absoluteTarget), normalizePath(absoluteRoot))) return false;
    const parentSegments = normalized.split('/').slice(0, -1);
    let directoryPath = absoluteRoot;
    let ruleRelativePath = '';
    const rootTask: DirectoryTask = { absolutePath: directoryPath, relativePath: '', inheritedIgnoreRules: [] };
    let inherited = await loadIgnoreRules(rootTask);
    for (const segment of parentSegments) {
      directoryPath = path.join(directoryPath, segment);
      ruleRelativePath = joinRelative(ruleRelativePath, segment);
      const task: DirectoryTask = { absolutePath: directoryPath, relativePath: ruleRelativePath, inheritedIgnoreRules: inherited };
      inherited = await loadIgnoreRules(task);
    }
    return !isIgnored(normalized, false, inherited);
  }

  private withOverrides(overrides: ScannerOptions): WorkspaceScannerOptions {
    return {
      ...this.options,
      maxFiles: positiveInteger(overrides.maxFiles, this.options.maxFiles, MAX_INDEX_FILES),
      maxFileSizeKb: positiveInteger(overrides.maxFileSizeKb, this.options.maxFileSizeKb, MAX_INDEX_FILE_SIZE_KB),
      includePatterns: validPatterns(overrides.includePatterns) ?? this.options.includePatterns,
      excludePatterns: validPatterns(overrides.excludePatterns) ?? this.options.excludePatterns,
      batchSize: positiveInteger(overrides.batchSize, this.options.batchSize, 512),
      includeLockFiles: overrides.includeLockFiles ?? this.options.includeLockFiles,
      onBatch: overrides.onBatch ?? this.options.onBatch
    };
  }
}

const NEVER_CANCELLED: CancellationTokenLike = { isCancellationRequested: false };

async function collectFileMetadata(
  root: string,
  absolutePath: string,
  relativePath: string,
  maxFileSizeKb: number,
  token?: ScannerCancellationToken
): Promise<ScannedFile | undefined> {
  try {
    const before = await fs.lstat(absolutePath);
    const realPath = await safeRealPath(root, absolutePath);
    if (!realPath || before.isSymbolicLink()) return undefined;
    if (!before.isFile() || before.size > maxFileSizeKb * 1024) return undefined;
    const digest = await hashFile(absolutePath, token, BINARY_SAMPLE_BYTES);
    if (isBinarySample(digest.sample)) return undefined;
    const after = await fs.lstat(absolutePath);
    if (after.isSymbolicLink() || !(await safeRealPath(root, absolutePath)) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) return undefined;
    const normalizedRelativePath = normalizePath(relativePath);
    const fileName = path.basename(absolutePath);
    const extension = path.extname(fileName).toLowerCase();
    return {
      path: normalizedRelativePath,
      absolutePath: realPath,
      workspaceRelativePath: normalizedRelativePath,
      fileName,
      extension,
      languageId: detectLanguage(extension, fileName),
      contentHash: digest.sha256,
      sizeBytes: after.size,
      lastModifiedAt: after.mtime.toISOString(),
      indexedAt: new Date().toISOString(),
      isGenerated: isGeneratedName(fileName)
    };
  } catch (error) {
    if (error instanceof OperationCancelledError) throw error;
    // Files may disappear or become inaccessible while a scan is in progress.
    return undefined;
  }
}

async function loadIgnoreRules(directory: DirectoryTask, token?: ScannerCancellationToken): Promise<readonly IgnoreRule[]> {
  const rules = [...directory.inheritedIgnoreRules];
  for (const fileName of ['.gitignore', '.contextproviderignore']) {
    throwIfCancellationRequested(token ?? NEVER_CANCELLED);
    const ignorePath = path.join(directory.absolutePath, fileName);
    try {
      const stat = await fs.lstat(ignorePath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 64 * 1024) throw new IndexingError(`Unsafe or oversized ignore file: ${fileName}`);
      const contents = await fs.readFile(ignorePath, 'utf8');
      const matcher = ignore().add(contents);
      rules.push({ basePath: directory.relativePath, matcher });
    } catch (error) {
      if (isMissingFile(error)) continue;
      // An unreadable ignore file must not silently broaden the scan.
      throw new IndexingError(`Cannot read ignore rules at ${ignorePath}`, { cause: error });
    }
  }
  return rules;
}

function isIgnored(relativePath: string, isDirectory: boolean, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const { basePath, matcher } of rules) {
    const relativeToRule = basePath ? relativePath.slice(basePath.length + 1) : relativePath;
    if (!relativeToRule) continue;
    const testPath = isDirectory ? `${relativeToRule}/` : relativeToRule;
    const result = matcher.test(testPath);
    if (result.ignored || result.unignored) ignored = result.ignored;
  }
  return ignored;
}

function isDefaultExcluded(relativePath: string, isDirectory: boolean, includeLockFiles = false): boolean {
  const normalized = normalizePath(relativePath).replace(/^\.\//, '');
  const segments = normalized.split('/');
  if (segments.some((segment) => (DEFAULT_EXCLUDED_DIRECTORIES as readonly string[]).includes(segment.toLowerCase()))) return true;
  if (isSensitiveWorkspacePath(normalized)) return true;
  if (!includeLockFiles && LOCK_FILES.has(path.posix.basename(normalized).toLowerCase())) return true;
  if (!isDirectory && matchesAny(normalized, DEFAULT_EXCLUDED_PATTERNS)) return true;
  return false;
}

const LOCK_FILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-lock.yml', 'bun.lock', 'bun.lockb', 'cargo.lock', 'poetry.lock', 'pipfile.lock', 'gemfile.lock', 'composer.lock', 'go.sum', 'podfile.lock', 'packages.lock.json']);

function matchesInclude(relativePath: string, patterns: readonly string[]): boolean {
  return patterns.length === 0 || matchesAny(relativePath, patterns);
}

function matchesAny(relativePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => minimatch(relativePath, pattern, { dot: true, matchBase: true }));
}

function isBinarySample(sample: Buffer): boolean {
  if (sample.includes(0)) return true;
  if (sample.length === 0) return false;
  let controlBytes = 0;
  for (const byte of sample) {
    if ((byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) || byte === 0x7f) controlBytes += 1;
  }
  return controlBytes / sample.length > 0.1;
}

function detectLanguage(extension: string, fileName: string): string {
  const name = fileName.toLowerCase();
  if (name === 'dockerfile') return 'dockerfile';
  if (name === 'makefile') return 'makefile';
  const byExtension: Readonly<Record<string, string>> = {
    '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
    '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
    '.cs': 'csharp', '.py': 'python', '.pyi': 'python', '.java': 'java', '.go': 'go',
    '.json': 'json', '.jsonc': 'jsonc', '.md': 'markdown', '.mdx': 'mdx', '.html': 'html',
    '.css': 'css', '.scss': 'scss', '.less': 'less', '.xml': 'xml', '.yaml': 'yaml', '.yml': 'yaml',
    '.toml': 'toml', '.sh': 'shellscript', '.ps1': 'powershell', '.sql': 'sql', '.rs': 'rust',
    '.php': 'php', '.rb': 'ruby', '.swift': 'swift', '.kt': 'kotlin', '.vue': 'vue', '.svelte': 'svelte'
  };
  return byExtension[extension] ?? 'plaintext';
}

function isGeneratedName(fileName: string): boolean {
  return /(?:\.generated|\.designer|\.g)\.[^.]+$/i.test(fileName);
}

function joinRelative(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  return Number.isSafeInteger(value) && value !== undefined && value > 0 ? Math.min(value, maximum) : fallback;
}

function validPatterns(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, 100).filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 256 && !item.includes('\0'));
}

async function safeRealPath(root: string, target: string): Promise<string | undefined> {
  try {
    const real = await fs.realpath(target);
    return isPathWithinRoot(normalizePath(real), normalizePath(root)) ? real : undefined;
  } catch { return undefined; }
}

async function isSafeDirectory(root: string, target: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(target);
    return stat.isDirectory() && !stat.isSymbolicLink() && Boolean(await safeRealPath(root, target));
  } catch { return false; }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isDirectoryClosed(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERR_DIR_CLOSED';
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function readGitStatuses(root: string, token?: ScannerCancellationToken): Promise<ReadonlyMap<string, GitFileStatus>> {
  if (token) throwIfCancellationRequested(token);
  try {
    const statusOutput = await runGitCommand(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], token);
    const trackedOutput = await runGitCommand(root, ['ls-files', '-z'], token);
    if (token) throwIfCancellationRequested(token);
    const statuses = new Map(parseTrackedFiles(trackedOutput.stdout));
    for (const [filePath, status] of parseGitStatus(statusOutput.stdout)) statuses.set(filePath, status);
    return statuses;
  } catch (error) {
    if (error instanceof OperationCancelledError) throw error;
    // Git metadata is optional; non-Git folders and missing Git binaries are supported.
    return new Map();
  }
}

async function runGitCommand(root: string, args: string[], token?: ScannerCancellationToken): Promise<GitCommandOutput> {
  const controller = new AbortController();
  const eventToken = token && 'onCancellationRequested' in token ? token as CancellationEventToken : undefined;
  const cancellationSubscription = eventToken?.onCancellationRequested(() => controller.abort());
  if (token?.isCancellationRequested) controller.abort();
  try {
    return await execFileAsync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: 10_000, signal: controller.signal
    }) as GitCommandOutput;
  } catch (error) {
    if (token?.isCancellationRequested) throw new OperationCancelledError();
    throw error;
  } finally {
    cancellationSubscription?.dispose();
  }
}

function parseTrackedFiles(output: string): ReadonlyMap<string, GitFileStatus> {
  return new Map(output.split('\0').filter(Boolean).map((filePath) => [normalizePath(filePath), 'clean' as const]));
}

function parseGitStatus(output: string): ReadonlyMap<string, GitFileStatus> {
  const statuses = new Map<string, GitFileStatus>();
  const records = output.split('\0');
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    const code = record.slice(0, 2);
    const filePath = normalizePath(record.slice(3));
    const status = mapGitStatus(code);
    statuses.set(filePath, status);
    if (code.includes('R') || code.includes('C')) index += 1; // -z includes the prior path in the following field.
  }
  return statuses;
}

function mapGitStatus(code: string): GitFileStatus {
  if (code === '??') return 'untracked';
  if (code.includes('U') || code === 'AA' || code === 'DD') return 'conflicted';
  if (code.includes('R')) return 'renamed';
  if (code.includes('C')) return 'copied';
  if (code.includes('D')) return 'deleted';
  if (code.includes('A')) return 'added';
  return 'modified';
}
