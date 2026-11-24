import * as fs from 'node:fs/promises';
import { watch as watchDirectory, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { MCP_CONSENT_FILE, MCP_SERVER_LABEL, MCP_SERVER_PROVIDER_ID, MCP_SERVER_VERSION } from '../constants';
import { JsonIndexStore } from '../indexing/index-store';
import { IncrementalUpdater } from '../indexing/incremental-updater';
import { watchWorkspaceFiles, type WorkspaceFileWatcher } from '../indexing/file-watcher';
import { WorkspaceUpdateQueue } from '../indexing/workspace-update-queue';
import { WorkspaceScanner } from '../indexing/workspace-scanner';
import { Logger } from '../utils/logger';
import { ActivationManager, type McpIntegrationStatus } from './activation';
import { getConsentState } from './consent';
import type { IntentType } from '../types';
import { LocalMetricsStore } from '../telemetry/local-metrics-store';
import { toWorkspaceRelativePath } from '../utils/paths';
import type { FileAnalysis, FileChangeEvent } from '../types';
import type { ScannedFile } from '../indexing/workspace-scanner';
import type { CancellationTokenLike } from '../utils/cancellation';
import type { LanguageAnalyzer } from '../analysis/analyzer-factory';
import { LatestContextPackPreviewSchema, LatestToolResponsePreviewSchema } from '../mcp/tool-schemas';
import { redactSecrets } from '../utils/redaction';
import { estimateTokens } from '../utils/tokens';
import type { ContextPreviewState } from '../ui/index-status-view';

export function createMcpActivation(context: vscode.ExtensionContext, logger: Logger): {
  readonly manager: ActivationManager;
  readonly sync: () => Promise<void>;
  readonly showStatus: () => Promise<void>;
  readonly onDidChange: vscode.Event<void>;
  readonly dispose: () => void;
  readonly index: {
    readonly getPanelState: () => Promise<{ consent: ReturnType<typeof getConsentState>; enabled: boolean; paused: boolean; index: import('../types').IndexStatus; fileCount: number; symbolCount: number; lastIndexedAt?: string }>;
    readonly getLatestPreview: () => Promise<ContextPreviewState | undefined>;
    readonly getLatestContextPackPreview: () => Promise<ContextPreviewState | undefined>;
    readonly rebuild: () => Promise<void>;
    readonly pause: () => Promise<void>;
    readonly resume: () => Promise<void>;
    readonly clear: () => Promise<void>;
  };
} {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const rootPath = folder?.uri.fsPath;
  const storagePath = (context.storageUri ?? context.globalStorageUri).fsPath;
  const storePath = path.join(storagePath, 'index.json');
  const metrics = new LocalMetricsStore(path.join(storagePath, 'local-metrics.json'));
  const consentPath = path.join(storagePath, MCP_CONSENT_FILE);
  const completionPath = path.join(storagePath, 'index-complete');
  const latestPackPath = path.join(storagePath, 'latest-context-pack.json');
  const latestResponsePath = path.join(storagePath, 'latest-tool-response.json');
  const indexCompleted = async (): Promise<boolean> => {
    try { await fs.access(completionPath); return true; } catch { return false; }
  };
  const indexCompletionTime = async (): Promise<string | undefined> => {
    try {
      const value = (await fs.readFile(completionPath, 'utf8')).trim();
      if (!Number.isNaN(Date.parse(value))) return value;
      return (await fs.stat(completionPath)).mtime.toISOString();
    } catch { return undefined; }
  };
  const scanner = new WorkspaceScanner();
  const store = new JsonIndexStore({ filePath: storePath });
  const analyzerCache = new Map<string, Promise<LanguageAnalyzer>>();
  const updater = rootPath ? new IncrementalUpdater(scanner, store, (file, token) => analyzeScannedFile(file, rootPath, token, analyzerCache), {
    concurrency: vscode.workspace.getConfiguration('contextprovider.indexing').get<number>('analysisConcurrency', 4),
    writeBatchSize: 64
  }) : undefined;
  let paused = false;
  let indexing = false;
  let indexError: { state: 'error'; indexedFiles: number; errorCode: string } | undefined;
  let updateToken: vscode.CancellationTokenSource | undefined;
  let activeUpdate: Promise<void> | undefined;
  const supported = typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function';
  let emitter: vscode.EventEmitter<void> | undefined;
  const stateEmitter = new vscode.EventEmitter<void>();
  let stateWatcher: FSWatcher | undefined;
  let workspaceWatcher: WorkspaceFileWatcher | undefined;
  let workspaceWatcherStarting: Promise<void> | undefined;
  let workspaceWatcherRestartTimer: ReturnType<typeof setTimeout> | undefined;
  let workspaceWatcherRestartCount = 0;
  let workspaceUpdateQueue: WorkspaceUpdateQueue | undefined;
  let stateTimer: ReturnType<typeof setTimeout> | undefined;
  let watcherRestartTimer: ReturnType<typeof setTimeout> | undefined;
  let watcherRestartCount = 0;
  let stateDisposed = false;
  const watchedNames = new Set(['local-metrics.json', 'latest-context-pack.json', 'latest-tool-response.json', 'index.json', 'index-complete']);
  const notifyStateChange = (): void => {
    if (stateTimer) clearTimeout(stateTimer);
    stateTimer = setTimeout(() => { stateTimer = undefined; stateEmitter.fire(); }, 100);
  };
  const scheduleWatcherRestart = (): void => {
    if (stateDisposed || watcherRestartCount >= 3 || watcherRestartTimer) return;
    const delay = 250 * (2 ** watcherRestartCount);
    watcherRestartCount += 1;
    watcherRestartTimer = setTimeout(() => {
      watcherRestartTimer = undefined;
      startStateWatcher();
    }, delay);
  };
  const startStateWatcher = (): void => {
    if (stateDisposed || stateWatcher) return;
    try {
      const watcher = watchDirectory(storagePath, (_event, fileName) => {
        const name = fileName?.toString();
        if (!name || watchedNames.has(name)) notifyStateChange();
      });
      stateWatcher = watcher;
      watcher.on('error', (error: Error) => {
        if (stateWatcher !== watcher) return;
        stateWatcher.close();
        stateWatcher = undefined;
        logger.warn('sidebar.state-watch-failed', { errorName: error.name });
        scheduleWatcherRestart();
      });
    } catch (error) {
      logger.warn('sidebar.state-watch-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
      scheduleWatcherRestart();
    }
  };
  void fs.mkdir(storagePath, { recursive: true }).then(startStateWatcher)
    .catch((error: unknown) => {
      logger.warn('sidebar.state-watch-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
      scheduleWatcherRestart();
    });

  const manager = new ActivationManager({
    supportsMcp: supported,
    getConsentState: async () => {
      if (!vscode.workspace.isTrusted) return 'declined';
      if (!vscode.workspace.getConfiguration().get<boolean>('contextprovider.enabled', false)) return 'declined';
      return getConsentState(context);
    },
    persistConsent: async (granted) => {
      await fs.mkdir(path.dirname(consentPath), { recursive: true });
      const temporary = `${consentPath}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({ enabled: granted }), 'utf8');
      await fs.rename(temporary, consentPath);
    },
    getIndexStatus: async () => {
      await store.initialize();
      const status = await store.getStatus();
      return status.state === 'not-initialized' && await indexCompleted()
        ? { state: 'ready', indexedFiles: 0 }
        : status;
    },
    ensureIndexed: async (token) => {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before indexing.');
      if (!rootPath || !updater) throw new Error('Open a workspace folder before enabling ContextProvider MCP.');
      await scanner.configureFromWorkspace();
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'ContextProvider: Indexing workspace', cancellable: false }, async (progress) => {
        await updater.update(rootPath, token, activeFilePriority(rootPath), (completed, total) => progress.report({ message: total ? `Analyzing changed files ${completed}/${total}` : 'Scanning workspace…' }));
      });
      await fs.mkdir(path.dirname(completionPath), { recursive: true });
      await fs.writeFile(completionPath, new Date().toISOString(), 'utf8');
    },
    prepareServer: async () => {
      const entry = path.join(context.extensionPath, 'dist', 'mcp-server-entry.js');
      await fs.access(entry);
      if (!rootPath) throw new Error('Open a workspace folder before starting ContextProvider MCP.');
    },
    registerProvider: () => {
      emitter = new vscode.EventEmitter<void>();
      const disposable = vscode.lm.registerMcpServerDefinitionProvider(MCP_SERVER_PROVIDER_ID, {
        onDidChangeMcpServerDefinitions: emitter.event,
        provideMcpServerDefinitions: async (token) => {
          if (token.isCancellationRequested || !vscode.workspace.isTrusted || manager.status.consentState === 'declined') return [];
          if (!vscode.workspace.getConfiguration().get<boolean>('contextprovider.enabled', false)) return [];
          const storeStatus = await store.getStatus();
          const status = storeStatus.state === 'not-initialized' && await indexCompleted()
            ? { state: 'ready' as const, indexedFiles: 0 }
            : storeStatus;
          if (status.state !== 'ready') return [];
          const entry = path.join(context.extensionPath, 'dist', 'mcp-server-entry.js');
          return [new vscode.McpStdioServerDefinition(
            MCP_SERVER_LABEL,
            process.execPath,
            [entry],
            {
              CONTEXTPROVIDER_WORKSPACE: rootPath ?? '',
              CONTEXTPROVIDER_INDEX_PATH: storePath,
              CONTEXTPROVIDER_CONSENT_PATH: consentPath,
              CONTEXTPROVIDER_INDEX_COMPLETE_PATH: completionPath,
              CONTEXTPROVIDER_METRICS_PATH: path.join(storagePath, 'local-metrics.json'),
              CONTEXTPROVIDER_LATEST_PACK_PATH: latestPackPath,
              CONTEXTPROVIDER_LATEST_RESPONSE_PATH: latestResponsePath,
              CONTEXTPROVIDER_TELEMETRY_ENABLED: String(vscode.workspace.getConfiguration().get<boolean>('contextprovider.telemetry.enabled', true)),
              CONTEXTPROVIDER_TELEMETRY_ENABLED_PATH: path.join(storagePath, 'telemetry-enabled.json')
            },
            MCP_SERVER_VERSION
          )];
        }
      });
      return { dispose: () => { disposable.dispose(); emitter?.dispose(); emitter = undefined; } };
    },
    onError: (event, error) => logger.error(event, { errorName: error instanceof Error ? error.name : 'UnknownError' }),
    onStatusChanged: () => { emitter?.fire(); notifyStateChange(); }
  });

  const sync = async (): Promise<void> => {
    if (!canWatchWorkspace()) updateToken?.cancel();
    await manager.sync();
    await syncWorkspaceWatcher();
    notifyStateChange();
  };
  const effectiveConsent = (): ReturnType<typeof getConsentState> => vscode.workspace.getConfiguration().get<boolean>('contextprovider.enabled', false) ? getConsentState(context) : 'declined';
  const canWatchWorkspace = (): boolean => Boolean(rootPath && folder && updater && !stateDisposed
    && vscode.workspace.isTrusted
    && (effectiveConsent() === 'workspace' || effectiveConsent() === 'global'));
  const scheduleWorkspaceWatcherRestart = (): void => {
    if (stateDisposed || workspaceWatcherRestartCount >= 3 || workspaceWatcherRestartTimer) return;
    const delay = 250 * (2 ** workspaceWatcherRestartCount);
    workspaceWatcherRestartCount += 1;
    workspaceWatcherRestartTimer = setTimeout(() => {
      workspaceWatcherRestartTimer = undefined;
      void syncWorkspaceWatcher();
    }, delay);
  };
  const queueWorkspaceUpdate = (events: readonly FileChangeEvent[]): void => {
    if (canWatchWorkspace() && !paused) workspaceUpdateQueue?.enqueue(events);
  };
  const syncWorkspaceWatcher = async (): Promise<void> => {
    if (!canWatchWorkspace()) {
      workspaceWatcher?.dispose();
      workspaceWatcher = undefined;
      if (workspaceWatcherRestartTimer) clearTimeout(workspaceWatcherRestartTimer);
      workspaceWatcherRestartTimer = undefined;
      workspaceWatcherRestartCount = 0;
      workspaceUpdateQueue?.clear();
      updateToken?.cancel();
      return;
    }
    if (workspaceWatcher || workspaceWatcherStarting || !folder) return;
    workspaceWatcherStarting = watchWorkspaceFiles(folder, scanner, queueWorkspaceUpdate, undefined, {
      onError: (error) => logger.warn('index.file-watch-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' })
    }).then((watcher) => {
      if (canWatchWorkspace()) {
        workspaceWatcher = watcher;
        workspaceWatcherRestartCount = 0;
      }
      else watcher.dispose();
    }).catch((error: unknown) => {
      logger.warn('index.file-watch-start-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
      scheduleWorkspaceWatcherRestart();
    }).finally(() => { workspaceWatcherStarting = undefined; });
    await workspaceWatcherStarting;
  };
  const runUpdate = async (clearFirst: boolean, showProgress = true): Promise<void> => {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before indexing.');
    if (effectiveConsent() !== 'workspace' && effectiveConsent() !== 'global') throw new Error('Workspace consent is required before indexing.');
    if (!rootPath || !updater) throw new Error('Open a workspace folder before indexing.');
    if (paused) throw new Error('Indexing is paused. Resume indexing before starting a scan.');
    if (activeUpdate) return activeUpdate;
    const source = new vscode.CancellationTokenSource();
    updateToken = source;
    activeUpdate = (async () => {
      const startedAt = Date.now();
      indexing = true; indexError = undefined;
      notifyStateChange();
      try {
        await scanner.configureFromWorkspace();
        if (clearFirst) {
          await store.clear(source.token);
          await fs.rm(completionPath, { force: true });
        }
        if (showProgress) {
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'ContextProvider: Indexing workspace', cancellable: true }, async (progress, progressToken) => {
            const cancellation = progressToken.onCancellationRequested(() => source.cancel());
            try {
              await updater.update(rootPath, source.token, activeFilePriority(rootPath), (completed, total) => progress.report({ message: total ? `Analyzing changed files ${completed}/${total}` : 'Scanning workspace…' }));
            } finally { cancellation.dispose(); }
          });
        } else {
          await updater.update(rootPath, source.token, activeFilePriority(rootPath));
        }
        if (!source.token.isCancellationRequested) {
          if (vscode.workspace.getConfiguration().get<boolean>('contextprovider.telemetry.enabled', true)) {
            const indexSize = await fs.stat(storePath).then((stat) => stat.size).catch(() => 0);
            await metrics.record({ type: 'indexing', durationMs: Date.now() - startedAt, indexSizeBytes: indexSize }).catch(() => undefined);
          }
          await fs.mkdir(path.dirname(completionPath), { recursive: true });
          await fs.writeFile(completionPath, new Date().toISOString(), 'utf8');
          await manager.sync();
        }
      } catch (error) {
        if (!source.token.isCancellationRequested) indexError = { state: 'error', indexedFiles: (await store.getStatus()).indexedFiles, errorCode: error instanceof Error ? error.name : 'INDEX_FAILED' };
        if (!source.token.isCancellationRequested) throw error;
      } finally {
        indexing = false; source.dispose(); updateToken = undefined; activeUpdate = undefined;
        notifyStateChange();
      }
    })();
    await activeUpdate;
  };
  workspaceUpdateQueue = new WorkspaceUpdateQueue(async (changes) => {
    if (changes.length && updater) await updater.applyFileChanges(changes, updateToken?.token);
    if (canWatchWorkspace() && !paused) await runUpdate(false, false);
  }, (error) => {
    indexError = {
      state: 'error',
      indexedFiles: manager.status.indexStatus.indexedFiles,
      errorCode: error instanceof Error ? error.name : 'FILE_WATCH_UPDATE_FAILED'
    };
    logger.warn('index.file-watch-update-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
    notifyStateChange();
  });
  const index = {
    getPanelState: async () => {
      let indexStatus: import('../types').IndexStatus;
      try { indexStatus = indexError ?? await store.getStatus(); }
      catch (error) { indexStatus = { state: 'error', indexedFiles: 0, errorCode: error instanceof Error ? error.name : 'INDEX_UNAVAILABLE' }; }
      const completed = indexStatus.state === 'not-initialized' && await indexCompleted();
      const status = indexing ? { state: 'indexing' as const, indexedFiles: indexStatus.indexedFiles }
        : completed ? { state: 'ready' as const, indexedFiles: 0, lastUpdatedAt: await indexCompletionTime() }
        : indexStatus;
      return {
        consent: effectiveConsent(), enabled: vscode.workspace.getConfiguration().get<boolean>('contextprovider.enabled', false), paused,
        index: status, fileCount: status.indexedFiles, symbolCount: await store.getSymbolCount().catch(() => 0),
        ...(status.state === 'ready' && status.lastUpdatedAt ? { lastIndexedAt: status.lastUpdatedAt } : {})
      };
    },
    getLatestPreview: async () => {
      const pack = await readContextPackPreview(latestPackPath, logger);
      let indexStatus: import('../types').IndexStatus;
      try { indexStatus = await store.getStatus(); }
      catch (error) {
        logger.warn('sidebar.preview-index-status-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
        indexStatus = { state: 'error', indexedFiles: 0, errorCode: 'INDEX_STATUS_UNAVAILABLE' };
      }
      const response = await readToolResponsePreview(latestResponsePath, logger, indexStatus);
      const responseTime = response?.generatedAt ? Date.parse(response.generatedAt) : Number.NaN;
      const packTime = pack?.generatedAt ? Date.parse(pack.generatedAt) : Number.NaN;
      if (pack?.executionId && response?.executionId === pack.executionId) return pack;
      if (response && Number.isFinite(responseTime) && (!pack || !Number.isFinite(packTime) || responseTime >= packTime)) return response;
      return pack;
    },
    getLatestContextPackPreview: () => readContextPackPreview(latestPackPath, logger),
    rebuild: () => runUpdate(true),
    pause: async () => {
      paused = true; updateToken?.cancel();
      notifyStateChange();
      await activeUpdate?.catch(() => undefined);
    },
    resume: async () => { paused = false; notifyStateChange(); await runUpdate(false); },
    clear: async () => {
      const wasPaused = paused;
      await index.pause(); await store.clear();
      await Promise.all([fs.rm(completionPath, { force: true }), fs.rm(latestPackPath, { force: true }), fs.rm(latestResponsePath, { force: true })]);
      indexError = undefined; paused = wasPaused;
      manager.refreshDefinitions();
      notifyStateChange();
    }
  };
  const showStatus = async (): Promise<void> => {
    const status = manager.status;
    void vscode.window.showInformationMessage(formatStatus(status));
  };
  const dispose = (): void => {
    stateDisposed = true;
    updateToken?.cancel();
    workspaceWatcher?.dispose();
    workspaceWatcher = undefined;
    if (workspaceWatcherRestartTimer) clearTimeout(workspaceWatcherRestartTimer);
    workspaceWatcherRestartTimer = undefined;
    workspaceUpdateQueue?.dispose();
    if (stateTimer) clearTimeout(stateTimer);
    if (watcherRestartTimer) clearTimeout(watcherRestartTimer);
    stateTimer = undefined;
    watcherRestartTimer = undefined;
    stateWatcher?.close();
    stateWatcher = undefined;
    stateEmitter.dispose();
  };
  return { manager, sync, showStatus, index, onDidChange: stateEmitter.event, dispose };
}

async function readContextPackPreview(filePath: string, logger: Logger): Promise<ContextPreviewState | undefined> {
  try {
    const parsed = LatestContextPackPreviewSchema.safeParse(JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown);
    if (!parsed.success) {
      logger.warn('mcp.preview.read-invalid');
      return undefined;
    }
    return {
      generatedAt: parsed.data.generatedAt,
      summary: redactSecrets(parsed.data.summary),
      content: redactSecrets(parsed.data.content),
      intent: parsed.data.intent,
      kind: 'context-pack',
      estimatedTokens: parsed.data.estimatedTokens,
      previewExcerptTokens: estimateTokens(parsed.data.content),
      evidence: parsed.data.evidence,
      ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
      ...(parsed.data.executionId ? { executionId: parsed.data.executionId } : {}),
      ...(parsed.data.protocolRequestId ? { protocolRequestId: parsed.data.protocolRequestId } : {}),
      ...(parsed.data.serverSessionId ? { serverSessionId: parsed.data.serverSessionId } : {}),
      ...(parsed.data.returnedTokens !== undefined ? { returnedTokens: parsed.data.returnedTokens } : {}),
      ...(parsed.data.responseBytes !== undefined ? { responseBytes: parsed.data.responseBytes } : {}),
      ...(parsed.data.estimator ? { estimator: parsed.data.estimator } : {}),
      ...(parsed.data.indexRevision ? { indexRevision: parsed.data.indexRevision } : {})
    };
  } catch (error) {
    if (!isMissingFile(error)) logger.warn('mcp.preview.read-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
    return undefined;
  }
}

async function readToolResponsePreview(filePath: string, logger: Logger, status: import('../types').IndexStatus): Promise<ContextPreviewState | undefined> {
  try {
    const parsed = LatestToolResponsePreviewSchema.safeParse(JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown);
    if (!parsed.success) {
      logger.warn('mcp.response-preview.read-invalid');
      return undefined;
    }
    const evidence = parsed.data.evidence.slice(0, 20);
    const content = [
      parsed.data.summary,
      '',
      'Evidence references:',
      ...(evidence.length ? evidence.map((item) => `- ${item.path}${item.startLine ? `:${item.startLine}` : ''}${item.endLine && item.endLine !== item.startLine ? `-${item.endLine}` : ''} [${item.evidenceType}]`) : ['- No evidence references returned.'])
    ].join('\n');
    const freshness = !parsed.data.indexRevision || status.state !== 'ready' || !status.lastUpdatedAt
      ? 'unknown'
      : parsed.data.indexRevision === status.lastUpdatedAt ? 'fresh' : 'stale';
    return {
      kind: 'tool-response',
      generatedAt: parsed.data.generatedAt,
      summary: redactSecrets(parsed.data.summary),
      content: redactSecrets(content),
      intent: intentForTool(parsed.data.toolName),
      estimatedTokens: parsed.data.estimatedTokens,
      previewExcerptTokens: estimateTokens(content),
      evidence,
      toolName: parsed.data.toolName,
      ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
      ...(parsed.data.executionId ? { executionId: parsed.data.executionId } : {}),
      ...(parsed.data.protocolRequestId ? { protocolRequestId: parsed.data.protocolRequestId } : {}),
      ...(parsed.data.serverSessionId ? { serverSessionId: parsed.data.serverSessionId } : {}),
      responseBytes: parsed.data.responseBytes,
      ...(parsed.data.estimator ? { estimator: parsed.data.estimator } : {}),
      resultCount: parsed.data.resultCount,
      ...(parsed.data.indexRevision ? { indexRevision: parsed.data.indexRevision } : {}),
      truncated: parsed.data.truncated,
      freshness
    };
  } catch (error) {
    if (!isMissingFile(error)) logger.warn('mcp.response-preview.read-failed', { errorName: error instanceof Error ? error.name : 'UnknownError' });
    return undefined;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function intentForTool(tool: string): IntentType {
  if (tool === 'understand_project') return 'understand_project';
  if (tool === 'plan_feature' || tool === 'find_reusable_components' || tool === 'find_similar_implementations' || tool === 'get_architecture_rules') return 'plan_feature';
  if (tool === 'diagnose_bug') return 'diagnose_bug';
  if (tool === 'get_change_impact' || tool === 'get_symbol_graph') return 'review_change';
  if (tool === 'find_test_evidence') return 'write_tests';
  return 'general_question';
}

function activeFilePriority(rootPath: string): readonly string[] {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (!active || active.scheme !== 'file') return [];
  const relative = toWorkspaceRelativePath(active.fsPath, rootPath);
  return relative ? [relative] : [];
}

async function analyzeScannedFile(file: ScannedFile, rootPath: string, token: CancellationTokenLike | undefined, cache: Map<string, Promise<LanguageAnalyzer>>): Promise<FileAnalysis | undefined> {
  const extension = path.extname(file.path).toLowerCase();
  if (!['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.cs'].includes(extension)) return undefined;
  if (token?.isCancellationRequested) throw new Error('Indexing cancelled.');
  const source = await fs.readFile(file.absolutePath, 'utf8');
  if (token?.isCancellationRequested) throw new Error('Indexing cancelled.');
  const document = { uri: vscode.Uri.file(file.absolutePath), getText: () => source } as vscode.TextDocument;
  const cancellationToken = {
    get isCancellationRequested(): boolean { return token?.isCancellationRequested ?? false; },
    onCancellationRequested: (_listener: () => void): vscode.Disposable => ({ dispose: () => undefined })
  } as vscode.CancellationToken;
  const language = extension === '.cs' ? 'csharp' : 'typescript';
  let analyzer = cache.get(language);
  if (!analyzer) {
    analyzer = language === 'csharp'
      ? import('../analysis/csharp-analyzer').then(({ CSharpAnalyzer }) => new CSharpAnalyzer({ workspaceRoot: rootPath }))
      : import('../analysis/typescript-analyzer').then(({ TypeScriptAnalyzer }) => new TypeScriptAnalyzer({ workspaceRoot: rootPath }));
    cache.set(language, analyzer);
  }
  return (await analyzer).analyze(document, cancellationToken);
}

export function formatStatus(status: McpIntegrationStatus): string {
  const index = status.indexStatus.state === 'ready' ? `ready (${status.indexStatus.indexedFiles} files)` : status.indexStatus.state;
  return [
    `Consent: ${status.consentState}`,
    `Index: ${index}`,
    `MCP registration: ${status.registrationState}`,
    `Server process: ${status.serverProcessState}`,
    `Available tools: ${status.availableTools.join(', ')}`,
    status.error ? `Error: ${status.error}` : undefined
  ].filter(Boolean).join('\n');
}
