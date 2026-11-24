import * as vscode from 'vscode';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { ENABLED_SETTING, LOG_LEVEL_SETTING, TELEMETRY_ENABLED_SETTING } from './constants';
import { requestConsent, setConsent } from './activation/consent';
import { createStatusBarItem, updateStatusBar } from './activation/status-bar';
import { registerCommands } from './commands/command-registry';
import { Logger } from './utils/logger';
import { createMcpActivation } from './activation/mcp-activation';
import { ContextProviderPanel } from './ui/context-provider-panel';
import { ValidationWorkflow, formatValidationReport } from './validation/validation-workflow';
import type { ValidationReport } from './types';
import { normalizePath } from './utils/paths';
import { getEvidenceLineRange, resolveWorkspaceEvidencePath } from './ui/evidence-navigation';
import { LocalMetricsStore } from './telemetry/local-metrics-store';
import { TelemetryService } from './telemetry/telemetry-service';
import { formatTokenSavingsReport } from './telemetry/token-usage-tracker';
import { formatPerformanceBenchmark, runPerformanceBenchmarks } from './performance/performance-benchmark';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('ContextProvider');
  const logger = new Logger(output, () => vscode.workspace.getConfiguration().get<import('./utils/logger').LogLevel>(LOG_LEVEL_SETTING, 'info'));
  context.subscriptions.push(output);

  const status = createStatusBarItem();
  context.subscriptions.push(status);
  const refresh = (): void => {
    const configured = vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false);
    updateStatusBar(status, configured);
  };
  const mcp = createMcpActivation(context, logger);
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const storagePath = (context.storageUri ?? context.globalStorageUri).fsPath;
  const telemetry = new TelemetryService(new LocalMetricsStore(path.join(storagePath, 'local-metrics.json')), () => vscode.workspace.getConfiguration().get<boolean>(TELEMETRY_ENABLED_SETTING, true));
  await telemetry.initialize();
  const persistTelemetryPreference = async (): Promise<void> => {
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, 'telemetry-enabled.json'), JSON.stringify({ enabled: vscode.workspace.getConfiguration().get<boolean>(TELEMETRY_ENABLED_SETTING, true) }), 'utf8');
  };
  await persistTelemetryPreference();
  let panel: ContextProviderPanel | undefined;
  const validation = workspaceRoot ? new ValidationWorkflow({
    workspaceRoot,
    indexPath: path.join(storagePath, 'index.json'),
    confirmBuild: async (name) => (await vscode.window.showWarningMessage(`${name} may write build outputs. Run it?`, { modal: true }, 'Run build', 'Skip')) === 'Run build',
    confirmTests: async (name) => (await vscode.window.showWarningMessage(`${name} may execute project test code. Run it?`, { modal: true }, 'Run tests', 'Skip')) === 'Run tests',
    onReport: (report) => {
      output.appendLine(formatValidationReport(report)); output.show(true);
      if (report.compile === 'pass' || report.compile === 'fail') void telemetry.recordCompile(report.compile === 'pass').catch(() => undefined);
      if (report.tests === 'pass' || report.tests === 'fail') void telemetry.recordTest(report.tests === 'pass').catch(() => undefined);
      if (report.architectureViolationCount) void telemetry.recordArchitectureViolations(report.architectureViolationCount).catch(() => undefined);
    }
  }) : undefined;
  const runValidation = async (): Promise<ValidationReport> => {
    if (!validation || !workspaceRoot) {
      const report: ValidationReport = { changedFiles: [], compile: 'unavailable', lint: 'unavailable', architecture: 'warning', architectureViolationCount: 0, tests: 'unavailable', affectedSymbols: 0, affectedCallers: [], affectedImplementations: [], affectedFiles: [], requiredTests: [], riskLevel: 'low', checks: [], issues: [{ description: 'Open a workspace folder before validating proposed changes.', severity: 'warning', recommendedAction: 'Open a project folder and rerun validation.' }], cancelled: false };
      output.appendLine(formatValidationReport(report));
      return report;
    }
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'ContextProvider: Validate Proposed Changes', cancellable: true }, async (progress, token) => {
      progress.report({ message: 'Detecting changes and analyzing local index evidence…' });
      const controller = new AbortController();
      const cancellation = token.onCancellationRequested(() => controller.abort());
      if (token.isCancellationRequested) controller.abort();
      try { return await validation.run(getDirtyWorkspaceFiles(workspaceRoot), controller.signal); }
      finally { cancellation.dispose(); }
    });
  };
  context.subscriptions.push(mcp.manager, { dispose: mcp.dispose });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration(ENABLED_SETTING)) void mcp.sync();
    if (event.affectsConfiguration(TELEMETRY_ENABLED_SETTING)) void persistTelemetryPreference().catch(() => logger.warn('telemetry.preference-write-failed'));
  }));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => { void mcp.sync(); }));
  panel = new ContextProviderPanel(context.extensionUri, {
    getIndexState: mcp.index.getPanelState,
    getLatestPreview: mcp.index.getLatestPreview,
    getLatestContextPackPreview: mcp.index.getLatestContextPackPreview,
    onDidChange: mcp.onDidChange,
    getTelemetryReport: telemetry.getReport.bind(telemetry),
    openEvidence: async (evidence) => {
      if (!workspaceRoot) throw new Error('No workspace is available to open evidence.');
      const filePath = await resolveWorkspaceEvidencePath(workspaceRoot, evidence);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      const editor = await vscode.window.showTextDocument(document);
      const { startLine, endLine } = getEvidenceLineRange(evidence, document.lineCount);
      const end = document.lineAt(endLine).range.end;
      const selection = new vscode.Range(startLine, 0, endLine, end.character);
      editor.selection = new vscode.Selection(startLine, 0, endLine, end.character);
      editor.revealRange(selection);
    },
    copyText: async (text) => { await vscode.env.clipboard.writeText(text); },
    validate: runValidation,
    performAction: async (action) => {
      if (action === 'rebuild') await mcp.index.rebuild();
      else if (action === 'pause') await mcp.index.pause();
      else if (action === 'resume') await mcp.index.resume();
      else if (action === 'clear') {
        const confirm = await vscode.window.showWarningMessage('Clear the local ContextProvider index?', { modal: true }, 'Clear index');
        if (confirm === 'Clear index') await mcp.index.clear();
      } else if (action === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', 'contextprovider');
      else if (action === 'toggleEnabled') {
        const enabled = vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false);
        await setConsent(context, enabled ? 'declined' : 'workspace');
        await mcp.sync(); refresh();
      }
    }
  });
  context.subscriptions.push(panel, vscode.window.registerWebviewViewProvider('contextprovider.sidebar', panel, { webviewOptions: { retainContextWhenHidden: true } }));
  registerCommands(context, logger, refresh, mcp.sync, mcp.showStatus, {
    openPanel: () => { void vscode.commands.executeCommand('workbench.view.extension.contextprovider'); },
    showLatest: async () => {
      if (!await panel.showLatest()) void vscode.window.showInformationMessage('No context pack has been generated yet.');
    },
    copyLatest: async () => {
      if (!await panel.copyLatest()) void vscode.window.showInformationMessage('No context pack is available to copy.');
    },
    showIndexStatus: async () => {
      const state = await mcp.index.getPanelState();
      void vscode.window.showInformationMessage(`Index: ${state.index.state}; files: ${state.fileCount}; symbols: ${state.symbolCount}; last indexed: ${state.lastIndexedAt ?? 'not indexed'}; health: ${state.paused ? 'paused' : state.index.state}.`);
    },
    rebuildIndex: async () => { await mcp.index.rebuild(); },
    clearIndex: async () => { await mcp.index.clear(); },
    validateChanges: async () => {
      const report = await runValidation();
      panel?.setValidationReport(report);
      await vscode.commands.executeCommand('workbench.view.extension.contextprovider');
      output.show(true);
    },
    showTokenSavingsReport: async () => {
      const report = await telemetry.getReport();
      output.appendLine(formatTokenSavingsReport(report));
      output.show(true);
      const choice = await vscode.window.showQuickPick(['Export as JSON', 'Export as CSV', 'Clear local metrics'], { placeHolder: 'Local metrics stay on this machine' });
      if (choice === 'Clear local metrics') {
        const confirm = await vscode.window.showWarningMessage('Clear all locally stored aggregate metrics?', { modal: true }, 'Clear metrics');
        if (confirm === 'Clear metrics') await telemetry.clear();
      } else if (choice === 'Export as JSON' || choice === 'Export as CSV') {
        const uri = await vscode.window.showSaveDialog({ saveLabel: 'Export metrics', filters: choice === 'Export as JSON' ? { JSON: ['json'] } : { CSV: ['csv'] } });
        if (uri?.scheme === 'file') {
          const content = choice === 'Export as JSON' ? await telemetry.exportJson() : await telemetry.exportCsv();
          await fs.writeFile(uri.fsPath, content, 'utf8');
        } else if (uri) void vscode.window.showWarningMessage('Metrics export is restricted to a local file path.');
      }
    },
    runPerformanceBenchmark: async () => {
      const results = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'ContextProvider: Run Performance Benchmark', cancellable: true }, async (_progress, token) => runPerformanceBenchmarks(token));
      output.appendLine(formatPerformanceBenchmark(results));
      output.show(true);
    }
  });

  if (vscode.workspace.workspaceFolders?.length && vscode.workspace.isTrusted) {
    const decision = await requestConsent(context);
    if (decision === 'workspace' || decision === 'global') {
      await setConsent(context, decision);
      logger.info('consent.granted', { scope: decision });
    } else {
      logger.info('consent.declined');
    }
  }
  await mcp.sync();
  refresh();
  logger.info('extension.activated');
}

function getDirtyWorkspaceFiles(root: string): string[] {
  const files = new Set<string>();
  for (const document of vscode.workspace.textDocuments) {
    if (!document.isDirty || document.uri.scheme !== 'file') continue;
    const relative = path.relative(root, document.uri.fsPath);
    if (relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) files.add(normalizePath(relative));
  }
  return [...files].sort();
}

export function deactivate(): void {
  // VS Code disposes registered subscriptions during extension shutdown.
}
