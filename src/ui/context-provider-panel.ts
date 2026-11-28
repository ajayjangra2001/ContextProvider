import * as vscode from 'vscode';
import type { ContextPack, EvidenceReference } from '../types';
import { createWebviewHtml } from './webview-html';
import { createContextPreview, indexHealth, type ContextPreviewState, type PanelState, type CopilotSetupStatus } from './index-status-view';
import { handleWebviewMessage, type PanelAction, type PreviewFilters } from './webview-message-handler';
import { estimateTokens } from '../utils/tokens';
import type { BenchmarkComparison, TokenSavingsReport, ValidationReport } from '../types';

const DEFAULT_FILTERS: PreviewFilters = { architecture: true, dependencies: true, tests: true, documentation: true, gitHistory: true };

export interface ContextProviderPanelServices {
  readonly getIndexState: () => Promise<Omit<PanelState, 'preview' | 'health'>>;
  readonly getLatestPreview: () => Promise<ContextPreviewState | undefined>;
  readonly getLatestContextPackPreview?: () => Promise<ContextPreviewState | undefined>;
  readonly performAction: (action: PanelAction) => Promise<void>;
  readonly copyText: (text: string) => Promise<void>;
  readonly validate: () => Promise<ValidationReport>;
  readonly getTelemetryReport?: () => Promise<TokenSavingsReport>;
  readonly getSetupStatus?: () => Promise<CopilotSetupStatus>;
  readonly getBenchmarkComparison?: () => Promise<BenchmarkComparison | null>;
  readonly importBenchmark?: () => Promise<void>;
  readonly clearBenchmark?: () => Promise<void>;
  readonly onDidChange?: vscode.Event<void>;
  readonly openEvidence?: (evidence: EvidenceReference) => Promise<void>;
}

export class ContextProviderPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private latestPack: ContextPack | undefined;
  private latestPackGeneratedAt = 0;
  private validationReport: ValidationReport | undefined;
  private filters: PreviewFilters = DEFAULT_FILTERS;
  private busy = false;
  private readonly disposables: vscode.Disposable[] = [];
  private stateChangeDisposable: vscode.Disposable | undefined;

  public constructor(private readonly extensionUri: vscode.Uri, private readonly services: ContextProviderPanelServices) {}

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.stateChangeDisposable?.dispose();
    this.stateChangeDisposable = this.services.onDidChange?.(() => { if (this.view?.visible) void this.refresh(); });
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources', 'webview')] };
    view.webview.html = createWebviewHtml(view.webview, this.extensionUri);
    this.disposables.push(view.webview.onDidReceiveMessage(async (message: unknown) => {
      try { await handleWebviewMessage(message, {
        getState: () => this.getState(),
        performAction: async (action) => {
            this.busy = action === 'rebuild' || action === 'resume' || action === 'toggleEnabled' || action === 'validate'
              || action === 'configureInstructions' || action === 'removeInstructions' || action === 'importBenchmark';
          await this.refresh();
          try {
            if (action === 'copyLatest') {
              const preview = await this.getLatestPreview();
              if (preview) await this.services.copyText(preview.content);
            } else if (action === 'validate') this.validationReport = await this.services.validate();
            else if (action === 'refreshMetrics') await this.services.getTelemetryReport?.();
            else if (action === 'importBenchmark') await this.services.importBenchmark?.();
            else if (action === 'clearBenchmark') await this.services.clearBenchmark?.();
            else await this.services.performAction(action);
            if (action === 'showLatest') this.view?.show?.(true);
          } finally { this.busy = false; await this.refresh(); }
        },
        updateFilters: async (filters) => { this.filters = filters; },
        ...(this.services.openEvidence ? { openEvidence: this.services.openEvidence } : {}),
        postState: (state) => { void view.webview.postMessage({ type: 'state', state }); }
      }); } catch (error) {
        const messageText = error instanceof Error ? error.message : 'The requested action failed.';
        void vscode.window.showErrorMessage(`ContextProvider: ${messageText}`);
      }
    }));
    const visibilityDisposable = view.onDidChangeVisibility(() => { if (view.visible) void this.refresh(); });
    if (visibilityDisposable) this.disposables.push(visibilityDisposable);
    void this.refresh();
  }

  public setLatestContextPack(pack: ContextPack | undefined): void {
    this.latestPack = pack;
    this.latestPackGeneratedAt = Date.now();
    void this.refresh();
  }
  public setValidationReport(report: ValidationReport): void { this.validationReport = report; void this.refresh(); }

  public dispose(): void {
    this.stateChangeDisposable?.dispose();
    this.stateChangeDisposable = undefined;
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.view = undefined;
  }

  public show(): void { this.view?.show(true); }
  public async copyLatest(): Promise<boolean> {
    const preview = await this.getLatestContextPack();
    if (!preview || preview.kind === 'tool-response') return false;
    await this.services.copyText(preview.content);
    return true;
  }
  public async showLatest(): Promise<boolean> {
    const preview = await this.getLatestContextPack();
    if (!preview || preview.kind === 'tool-response') return false;
    await vscode.commands.executeCommand('workbench.view.extension.contextprovider');
    this.view?.show(true);
    await this.refresh();
    return true;
  }

  private async getState(): Promise<PanelState> {
    const index = await this.services.getIndexState();
    const currentIndex = this.busy ? { state: 'indexing' as const, indexedFiles: index.index.indexedFiles } : index.index;
    const storedPreview = await this.getLatestPreview();
    const telemetryReport = await this.services.getTelemetryReport?.();
    const setupStatus = await this.services.getSetupStatus?.();
    const benchmarkComparison = await this.services.getBenchmarkComparison?.() ?? null;
    const latestExecution = telemetryReport?.recentExecutions[0];
    const preview = storedPreview ? {
      ...storedPreview,
      activityCorrelation: storedPreview.executionId && latestExecution?.executionId
        ? storedPreview.executionId === latestExecution.executionId ? 'same-execution' as const : 'different-execution' as const
        : 'unknown' as const,
      indexRevisionCorrelation: storedPreview.indexRevision && latestExecution?.indexRevision
        ? storedPreview.indexRevision === latestExecution.indexRevision ? 'same-revision' as const : 'different-revision' as const
        : 'unknown' as const
    } : undefined;
    return {
      ...index,
      index: currentIndex,
      health: indexHealth(currentIndex, index.consent, index.paused),
      ...(preview ? { preview } : {}),
      ...(setupStatus ? { setupStatus } : {}),
      ...(this.validationReport ? { validationReport: this.validationReport } : {}),
      ...(telemetryReport ? { telemetryReport } : {}),
      benchmarkComparison,
    };
  }
  private async getLatestPreview(): Promise<ContextPreviewState | undefined> {
    const persisted = await this.services.getLatestPreview();
    const persistedAt = persisted?.generatedAt ? Date.parse(persisted.generatedAt) : Number.NaN;
    if (persisted && Number.isFinite(persistedAt) && persistedAt >= this.latestPackGeneratedAt) {
      return filterPreview(persisted, this.filters);
    }
    return this.latestPack ? createContextPreview(this.latestPack, this.filters)
      : persisted ? filterPreview(persisted, this.filters) : undefined;
  }
  private async getLatestContextPack(): Promise<ContextPreviewState | undefined> {
    const persisted = await this.services.getLatestContextPackPreview?.();
    if (persisted) return filterPreview(persisted, this.filters);
    return this.latestPack ? createContextPreview(this.latestPack, this.filters)
      : this.services.getLatestContextPackPreview ? undefined : await this.getLatestPreview();
  }
  private async refresh(): Promise<void> { if (this.view) await this.view.webview.postMessage({ type: 'state', state: await this.getState() }); }
}

function filterPreview(preview: ContextPreviewState, filters: PreviewFilters): ContextPreviewState {
  const visible = preview.evidence.filter((item) => {
    const key = item.evidenceType === 'architecture' ? 'architecture' : item.evidenceType === 'dependency' ? 'dependencies' : item.evidenceType === 'test' ? 'tests' : item.evidenceType === 'documentation' ? 'documentation' : item.evidenceType === 'history' ? 'gitHistory' : undefined;
    return key === undefined || filters[key];
  });
  let content = preview.content;
  if (!filters.architecture) {
    content = replaceSection(content, '# Architecture summary', '# Reusable components', 'Architecture omitted by user.');
    content = replaceSection(content, '# Constraints', '# Relevant tests', 'Constraints omitted by user.');
  }
  if (!filters.tests) content = replaceSection(content, '# Relevant tests', '# Plan or diagnosis', 'Tests omitted by user.');
  const references = visible.length ? visible.map((item) => `- ${item.path}${item.startLine ? `:${item.startLine}` : ''} [${item.evidenceType}]`).join('\n') : '(no selected evidence references)';
  content = replaceSection(content, '# Evidence excerpts', '# Next best actions', references);
  content = content.slice(0, 100_000);
  return { ...preview, previewExcerptTokens: estimateTokens(content), evidence: visible, content };
}

function replaceSection(content: string, heading: string, nextHeading: string, replacement: string): string {
  const start = content.indexOf(heading);
  if (start < 0) return content;
  const bodyStart = start + heading.length;
  const end = content.indexOf(nextHeading, bodyStart);
  if (end < 0) return content;
  return `${content.slice(0, bodyStart)}\n${replacement}\n\n${content.slice(end)}`;
}
