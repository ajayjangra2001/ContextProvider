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
import { BenchmarkStore, createBlankBenchmarkRun } from './benchmark/benchmark-store';
import {
  CONTEXTPROVIDER_RETRIEVAL_WORKFLOW,
  inspectManagedWorkflow,
  primaryWorkspaceTarget,
  removeManagedWorkflow,
  upsertManagedWorkflow,
  workflowSetupBlockReason
} from './activation/copilot-instructions';
import type { CopilotSetupStatus } from './ui/index-status-view';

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
  const workspaceTarget = primaryWorkspaceTarget(vscode.workspace.workspaceFolders);
  const workspaceRoot = workspaceTarget?.root;
  const workflowSkipKey = 'contextprovider.copilotWorkflowSetupSkipped';
  const workflowFilePath = workspaceTarget ? path.join(workspaceTarget.root, '.github', 'copilot-instructions.md') : undefined;
  let setupStatus: CopilotSetupStatus = {
    state: 'blocked',
    message: 'MCP unavailable or blocked until workspace trust and explicit consent are available.',
    ...(workflowFilePath ? { target: workflowFilePath } : {})
  };
  const getSetupStatus = async (): Promise<CopilotSetupStatus> => setupStatus;
  const refreshWorkflowSetup = async (offerSetup: boolean): Promise<void> => {
    if (!workspaceTarget || !workflowFilePath) {
      setupStatus = { state: 'blocked', message: 'MCP unavailable or blocked: open a workspace folder first.' };
      return;
    }
    const managedState = await inspectManagedWorkflow(workspaceTarget.root);
    if (managedState.state === 'failed') {
      setupStatus = { state: 'failed', message: managedState.reason, target: workflowFilePath };
      return;
    }
    const blockReason = workflowSetupBlockReason({
      trusted: vscode.workspace.isTrusted,
      enabled: vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false),
      consented: mcp.manager.status.consentState === 'workspace' || mcp.manager.status.consentState === 'global',
      registrationState: mcp.manager.status.registrationState
    });
    if (blockReason) {
      const knownReason = mcp.manager.status.registrationState === 'error' ? mcp.manager.status.error : undefined;
      setupStatus = {
        state: 'blocked',
        message: knownReason ? `${blockReason} Reason: ${knownReason}`
          : managedState.state === 'absent' ? blockReason
            : `${blockReason} Existing managed instructions are inactive; remove them if this workflow is no longer wanted.`,
        target: workflowFilePath,
        ...(managedState.state === 'absent' || managedState.state === 'blocked' ? {} : { action: 'remove' })
      };
      return;
    }
    if (managedState.state === 'blocked') {
      setupStatus = { state: 'blocked', message: managedState.reason, target: workflowFilePath };
      return;
    }
    if (managedState.state === 'unchanged') {
      setupStatus = {
        state: 'configured',
        message: 'Managed instructions are present. Provider registration succeeded; organization policy may still restrict Copilot access.',
        target: workflowFilePath
      };
      return;
    }
    if (managedState.state === 'configured') {
      const result = await upsertManagedWorkflow(workspaceTarget.root);
      if (result.state === 'configured' || result.state === 'unchanged') {
        setupStatus = {
          state: 'configured',
          message: 'Updated only the previously managed workflow block. Organization policy may still restrict Copilot access.',
          target: workflowFilePath,
          updatedAt: new Date().toISOString()
        };
      } else {
        setupStatus = { state: result.state === 'blocked' ? 'blocked' : 'failed', message: 'reason' in result ? result.reason : 'Workflow update did not complete.', target: workflowFilePath };
      }
      return;
    }

    setupStatus = {
      state: 'requires-approval',
      message: workspaceTarget.folderCount > 1
        ? `Approve setup in the primary workspace folder “${workspaceTarget.name}” only. Other workspace roots will not be modified.`
        : 'Approve adding the managed ContextProvider workflow block to this workspace instructions file.',
      target: workflowFilePath,
      action: 'configure'
    };
    if (!offerSetup || context.workspaceState.get<boolean>(workflowSkipKey, false)) return;
    const approval = await vscode.window.showWarningMessage(
      'Add ContextProvider workflow instructions to this workspace?',
      {
        modal: true,
        detail: workspaceTarget.folderCount > 1
          ? `Only the primary indexed workspace folder will be modified: ${workspaceTarget.root}. Other roots and user-global instructions will not be changed.`
          : `Only this file will be modified: ${workflowFilePath}. VS Code settings and MCP definitions will not be changed.`
      },
      'Add instructions',
      'Not now'
    );
    if (approval !== 'Add instructions') {
      await context.workspaceState.update(workflowSkipKey, true);
      return;
    }
    const result = await upsertManagedWorkflow(workspaceTarget.root, CONTEXTPROVIDER_RETRIEVAL_WORKFLOW);
    if (result.state === 'configured' || result.state === 'unchanged') {
      setupStatus = {
        state: 'configured',
        message: 'Managed workflow instructions are configured. Provider registration succeeded; organization policy may still restrict Copilot access.',
        target: workflowFilePath,
        updatedAt: new Date().toISOString()
      };
    } else {
      setupStatus = { state: result.state === 'blocked' ? 'blocked' : 'failed', message: 'reason' in result ? result.reason : 'Workflow update did not complete.', target: workflowFilePath };
    }
  };
  const syncIntegration = async (offerSetup = false, forceRetry = false): Promise<void> => {
    await mcp.manager.sync(forceRetry);
    await refreshWorkflowSetup(offerSetup);
    mcp.manager.refreshDefinitions();
  };
  const configureInstructions = async (): Promise<void> => {
    if (!workspaceTarget || !workflowFilePath) return;
    const blockReason = workflowSetupBlockReason({
      trusted: vscode.workspace.isTrusted,
      enabled: vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false),
      consented: mcp.manager.status.consentState === 'workspace' || mcp.manager.status.consentState === 'global',
      registrationState: mcp.manager.status.registrationState
    });
    if (blockReason) {
      setupStatus = { state: 'blocked', message: blockReason, target: workflowFilePath };
      return;
    }
    await context.workspaceState.update(workflowSkipKey, false);
    const approval = await vscode.window.showWarningMessage(
      'Approve ContextProvider workflow instructions for the primary workspace folder?',
      {
        modal: true,
        detail: workspaceTarget.folderCount > 1
          ? `Only ${workspaceTarget.root} will be modified. Other workspace roots and user-global instructions will not be changed.`
          : `Only ${workflowFilePath} will be modified. VS Code settings and MCP definitions will not be changed.`
      },
      'Add instructions',
      'Cancel'
    );
    if (approval !== 'Add instructions') return;
    const result = await upsertManagedWorkflow(workspaceTarget.root);
    if (result.state === 'configured' || result.state === 'unchanged') {
      setupStatus = {
        state: 'configured',
        message: 'Managed workflow instructions are configured; organization policy may still restrict Copilot access.',
        target: workflowFilePath,
        updatedAt: new Date().toISOString()
      };
    } else {
      setupStatus = { state: result.state === 'blocked' ? 'blocked' : 'failed', message: 'reason' in result ? result.reason : 'Workflow removal did not complete.', target: workflowFilePath };
    }
    mcp.manager.refreshDefinitions();
  };
  const removeInstructions = async (): Promise<void> => {
    if (!workspaceTarget || !workflowFilePath || !vscode.workspace.isTrusted) {
      setupStatus = { state: 'blocked', message: 'Grant Workspace Trust before modifying workspace instructions.' };
      return;
    }
    const approval = await vscode.window.showWarningMessage(
      'Remove only the ContextProvider-managed workflow block?',
      { modal: true, detail: `Unmanaged instructions will be preserved. Target: ${workflowFilePath}` },
      'Remove managed block',
      'Cancel'
    );
    if (approval !== 'Remove managed block') return;
    const result = await removeManagedWorkflow(workspaceTarget.root);
    if (result.state === 'removed' || result.state === 'absent') {
      setupStatus = {
        state: 'blocked',
        message: 'The managed workflow block is removed. Approved local indexing remains available.',
        target: workflowFilePath
      };
    } else {
      setupStatus = { state: result.state === 'blocked' ? 'blocked' : 'failed', message: 'reason' in result ? result.reason : 'Workflow removal did not complete.', target: workflowFilePath };
    }
    mcp.manager.refreshDefinitions();
  };
  const storagePath = (context.storageUri ?? context.globalStorageUri).fsPath;
  const telemetry = new TelemetryService(new LocalMetricsStore(path.join(storagePath, 'local-metrics.json')), () => vscode.workspace.getConfiguration().get<boolean>(TELEMETRY_ENABLED_SETTING, true));
  await telemetry.initialize();
  const persistTelemetryPreference = async (): Promise<void> => {
    await fs.mkdir(storagePath, { recursive: true });
    await fs.writeFile(path.join(storagePath, 'telemetry-enabled.json'), JSON.stringify({ enabled: vscode.workspace.getConfiguration().get<boolean>(TELEMETRY_ENABLED_SETTING, true) }), 'utf8');
  };
  await persistTelemetryPreference();

  const benchmarkStore = new BenchmarkStore(path.join(storagePath, 'benchmark-runs.json'));

  const runImportBenchmark = async (): Promise<void> => {
    // Step 1: offer to open the documentation / template
    const choice = await vscode.window.showQuickPick(
      [
        { label: '$(file-code) Import benchmark JSON file', description: 'Select a JSON file containing an array of benchmark run objects' },
        { label: '$(keyboard) Enter two summary values manually', description: 'Enter baseline and ContextProvider input-token counts directly' },
        { label: '$(trash) Clear stored benchmark data', description: 'Remove all previously imported benchmark records' },
        { label: '$(book) Copy blank run template to clipboard', description: 'Get the template JSON for one pair (baseline + contextprovider)' },
      ],
      { placeHolder: 'ContextProvider: Import benchmark data' },
    );

    if (!choice) return;

    if (choice.label.includes('Clear stored benchmark data')) {
      const confirm = await vscode.window.showWarningMessage(
        'Remove all stored benchmark data?',
        { modal: true },
        'Remove benchmark data',
        'Cancel',
      );
      if (confirm !== 'Remove benchmark data') return;
      await benchmarkStore.clear();
      void vscode.window.showInformationMessage('ContextProvider: Benchmark data cleared.');
      return;
    }

    if (choice.label.includes('Copy blank run template')) {
      const template = [createBlankBenchmarkRun('baseline', 'pair-1'), createBlankBenchmarkRun('contextprovider', 'pair-1')];
      await vscode.env.clipboard.writeText(`${JSON.stringify(template, null, 2)}\n`);
      void vscode.window.showInformationMessage('ContextProvider: Blank benchmark template copied to clipboard. Fill in the values and import the file.');
      return;
    }

    if (choice.label.includes('Enter two summary values manually')) {
      // Show the user what ContextProvider measured from recent runs so they know context
      const recentReport = await telemetry.getReport();
      const latestExec = recentReport.recentExecutions.find(
        (e) => e.estimatedTokens !== undefined,
      ) ?? recentReport.recentExecutions[0];
      const cpContextInfo = latestExec
        ? `Most recent ContextProvider call: ${latestExec.toolName} · ~${latestExec.estimatedTokens ?? 'N/A'} response tokens · ${latestExec.durationMs !== undefined ? `${(latestExec.durationMs / 1000).toFixed(1)}s` : 'duration N/A'}\n\nNote: these are ContextProvider response tokens, NOT total Copilot input tokens.\nTo get total Copilot input tokens: open Copilot Chat → kebab menu → "View usage" or check the Copilot billing dashboard.`
        : 'No recent ContextProvider executions found. Run a task with ContextProvider first, then compare.';
      void vscode.window.showInformationMessage(
        `ContextProvider: Benchmark entry guidance`,
        { modal: true, detail: `${cpContextInfo}\n\nYou need TWO numbers from REAL Copilot runs:\n1. Baseline run (ContextProvider disabled): total input tokens\n2. ContextProvider run (ContextProvider enabled): total input tokens\n\nBoth numbers must come from the same task with the same model.\nIf Copilot does not show token counts, record them as unavailable and use the JSON import instead.` },
        'Continue',
        'Cancel',
      ).then(async (proceed) => { if (proceed !== 'Continue') return; });
      // Continue directly — the info message is non-blocking guidance
      
      // Collect baseline input tokens
      const baselineInput = await vscode.window.showInputBox({
        prompt: 'Baseline (without ContextProvider) — total Copilot input tokens for the complete task. Source: Copilot Chat → "View usage" or billing dashboard.',
        placeHolder: 'e.g. 24500 — enter the number Copilot reported, or 0 to skip',
        validateInput: (v) => {
          const n = Number(v);
          if (!Number.isInteger(n) || n < 0) return 'Enter a non-negative integer (0 to skip token comparison).';
          return undefined;
        },
      });
      if (baselineInput === undefined) return;

      const cpInput = await vscode.window.showInputBox({
        prompt: 'ContextProvider run — total Copilot input tokens for the same task. Source: Copilot Chat → "View usage" or billing dashboard.',
        placeHolder: 'e.g. 18200 — enter the number Copilot reported, or 0 to skip',
        validateInput: (v) => {
          const n = Number(v);
          if (!Number.isInteger(n) || n < 0) return 'Enter a non-negative integer (0 to skip token comparison).';
          return undefined;
        },
      });
      if (cpInput === undefined) return;

      const taskId = await vscode.window.showInputBox({
        prompt: 'Task name or ID (describe the task briefly)',
        placeHolder: 'e.g. explain-architecture',
        validateInput: (v) => (v.trim() === '' ? 'Required.' : undefined),
      });
      if (!taskId) return;

      const assistant = await vscode.window.showInputBox({
        prompt: 'Target assistant/client identifier',
        value: 'github-copilot',
        validateInput: (v) => (v.trim() === '' ? 'Required.' : undefined),
      });
      if (!assistant) return;

      const model = await vscode.window.showInputBox({
        prompt: 'Model identifier',
        placeHolder: 'e.g. gpt-4o',
        validateInput: (v) => (v.trim() === '' ? 'Required.' : undefined),
      });
      if (!model) return;

      const repositoryId = workspaceRoot
        ? (vscode.workspace.workspaceFolders?.[0]?.name ?? path.basename(workspaceRoot))
        : 'unknown';

      const now = new Date().toISOString();
      const pairId = 'manual-pair-1';
      // 0 means the user chose to skip — store as null so comparison is marked unavailable
      const baselineTokens = Number(baselineInput) > 0 ? Number(baselineInput) : null;
      const cpTokens = Number(cpInput) > 0 ? Number(cpInput) : null;
      const rawRuns = [
        {
          schemaVersion: 1,
          benchmarkId: 'manual-entry',
          taskId: taskId.trim(),
          pairId,
          runId: `baseline-${pairId}`,
          condition: 'baseline',
          assistant: assistant.trim(),
          repositoryId,
          repositoryCommit: null,
          model: model.trim(),
          configurationId: null,
          extensionVersion: null,
          integration: null,
          timestamp: now,
          inputTokens: baselineTokens,
          outputTokens: null,
          cachedInputTokens: null,
          tokenAccountingSemantics: null,
          measurementSource: baselineTokens !== null ? 'User-entered measured usage' : 'User-entered — token count not provided',
          measurementKind: 'manual',
          usageCoverage: baselineTokens !== null ? 'unknown' : 'unknown',
          endToEndDurationMs: null,
          approvalWaitMs: null,
          contextProviderRetrievalDurationMs: null,
          indexState: 'unknown',
          outcome: 'notReviewed',
          acceptanceCriteria: null,
          reviewerReference: null,
          sourceReference: null,
          limitations: baselineTokens !== null
            ? 'Manually entered; not automatically captured telemetry.'
            : 'Token count not provided. Run the same task in Copilot without ContextProvider to obtain a real value.',
          collectionMethod: 'manual',
        },
        {
          schemaVersion: 1,
          benchmarkId: 'manual-entry',
          taskId: taskId.trim(),
          pairId,
          runId: `contextprovider-${pairId}`,
          condition: 'contextprovider',
          assistant: assistant.trim(),
          repositoryId,
          repositoryCommit: null,
          model: model.trim(),
          configurationId: null,
          extensionVersion: null,
          integration: null,
          timestamp: now,
          inputTokens: cpTokens,
          outputTokens: null,
          cachedInputTokens: null,
          tokenAccountingSemantics: null,
          measurementSource: cpTokens !== null ? 'User-entered measured usage' : 'User-entered — token count not provided',
          measurementKind: 'manual',
          usageCoverage: 'unknown',
          endToEndDurationMs: null,
          approvalWaitMs: null,
          contextProviderRetrievalDurationMs: null,
          indexState: 'unknown',
          outcome: 'notReviewed',
          acceptanceCriteria: null,
          reviewerReference: null,
          sourceReference: null,
          limitations: cpTokens !== null
            ? 'Manually entered; not automatically captured telemetry.'
            : 'Token count not provided.',
          collectionMethod: 'manual',
        },
      ];

      const result = await benchmarkStore.import(rawRuns, now);
      if (result.rejected > 0) {
        const errorMessages = result.validationErrors
          .flatMap(({ runIndex, errors }) => errors.map((e) => `Run ${runIndex}: ${e.field}: ${e.message}`))
          .join('\n');
        void vscode.window.showErrorMessage(`ContextProvider: ${result.rejected} run(s) rejected.\n${errorMessages}`);
      } else {
        const c = result.comparison;
        const tokenLine = c.aggregateInputTokensSaved !== null
          ? `Input tokens: ${c.sumBaselineInputTokens ?? 'N/A'} → ${c.sumContextProviderInputTokens ?? 'N/A'} (${(c.aggregateInputTokenReductionPercent ?? 0).toFixed(1)}% ${(c.aggregateInputTokensSaved ?? 0) >= 0 ? 'reduction' : 'increase'}).`
          : baselineTokens === null || cpTokens === null
            ? 'Token comparison unavailable — one or both token counts were left as 0/skipped. Re-import with real measured values from Copilot to see the comparison.'
            : 'Token comparison unavailable (zero baseline).';
        void vscode.window.showInformationMessage(`ContextProvider: ${result.accepted} run(s) imported. ${tokenLine} Single-task comparison; not general evidence of overall savings.`);
      }
      return;
    }

    // File import path
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { JSON: ['json'] },
      openLabel: 'Import benchmark JSON',
    });
    if (!uris || uris.length === 0) return;
    const uri = uris[0];
    if (!uri || uri.scheme !== 'file') {
      void vscode.window.showWarningMessage('ContextProvider: Benchmark import is restricted to local files.');
      return;
    }

    let rawContent: string;
    try {
      rawContent = await fs.readFile(uri.fsPath, 'utf8');
    } catch (err) {
      void vscode.window.showErrorMessage(`ContextProvider: Could not read file. ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawContent);
    } catch (err) {
      void vscode.window.showErrorMessage(`ContextProvider: File is not valid JSON. ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const rawRuns = Array.isArray(parsed) ? parsed : [parsed];
    const collectedAt = new Date().toISOString();
    const result = await benchmarkStore.import(rawRuns as unknown[], collectedAt);

    if (result.validationErrors.length > 0) {
      const summary = result.validationErrors.slice(0, 5)
        .flatMap(({ runIndex, errors }) => errors.map((e) => `Run ${runIndex}: ${e.field}: ${e.message}`))
        .join('\n');
      const more = result.validationErrors.length > 5 ? `\n…and ${result.validationErrors.length - 5} more.` : '';
      if (result.accepted === 0) {
        void vscode.window.showErrorMessage(`ContextProvider: All ${result.rejected} run(s) rejected.\n${summary}${more}`);
        return;
      }
      void vscode.window.showWarningMessage(`ContextProvider: ${result.accepted} run(s) accepted, ${result.rejected} rejected.\n${summary}${more}`);
    }

    if (result.accepted > 0) {
      const c = result.comparison;
      const tokenLine = c.aggregateInputTokensSaved !== null
        ? `Input tokens: ${c.sumBaselineInputTokens ?? 'N/A'} → ${c.sumContextProviderInputTokens ?? 'N/A'} (${(c.aggregateInputTokenReductionPercent ?? 0).toFixed(1)}% ${(c.aggregateInputTokensSaved ?? 0) >= 0 ? 'reduction' : 'increase'}).`
        : 'Token comparison unavailable (missing or zero baseline).';
      const caveat = c.isSinglePair ? ' Single-task comparison; not general evidence of overall savings.' : '';
      void vscode.window.showInformationMessage(`ContextProvider: ${result.accepted} run(s) imported, ${c.compatiblePairCount} comparable pair(s).${caveat} ${tokenLine}`);
      if (c.excludedReasons.length > 0) {
        output.appendLine('ContextProvider benchmark import — excluded or flagged:\n' + c.excludedReasons.join('\n'));
      }
    }
  };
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
    if (event.affectsConfiguration(ENABLED_SETTING)) {
      void syncIntegration(vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false));
    }
    if (event.affectsConfiguration(TELEMETRY_ENABLED_SETTING)) void persistTelemetryPreference().catch(() => logger.warn('telemetry.preference-write-failed'));
  }));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => { void syncIntegration(true); }));
  panel = new ContextProviderPanel(context.extensionUri, {
    getIndexState: mcp.index.getPanelState,
    getLatestPreview: mcp.index.getLatestPreview,
    getLatestContextPackPreview: mcp.index.getLatestContextPackPreview,
    onDidChange: mcp.onDidChange,
    getTelemetryReport: telemetry.getReport.bind(telemetry),
    getSetupStatus,
    getBenchmarkComparison: () => benchmarkStore.getComparison(),
    importBenchmark: runImportBenchmark,
    clearBenchmark: async () => {
      const confirm = await vscode.window.showWarningMessage('Remove all stored benchmark data?', { modal: true }, 'Remove benchmark data', 'Cancel');
      if (confirm !== 'Remove benchmark data') return;
      await benchmarkStore.clear();
      void vscode.window.showInformationMessage('ContextProvider: Benchmark data cleared.');
    },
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
        await syncIntegration(!enabled, true); refresh();
      } else if (action === 'configureInstructions') {
        await configureInstructions();
      } else if (action === 'removeInstructions') {
        await removeInstructions();
      }
    }
  });
  context.subscriptions.push(panel, vscode.window.registerWebviewViewProvider('contextprovider.sidebar', panel, { webviewOptions: { retainContextWhenHidden: true } }));
  registerCommands(context, logger, refresh, () => syncIntegration(false, true), mcp.showStatus, {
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
    },
    importBenchmark: runImportBenchmark,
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
  await syncIntegration(vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false));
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
