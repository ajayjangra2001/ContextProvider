import * as vscode from 'vscode';
import { COMMANDS, ENABLED_SETTING } from '../constants';
import { resetConsent, setConsent } from '../activation/consent';
import { Logger } from '../utils/logger';

export interface UiCommandHandlers {
  readonly openPanel: () => void;
  readonly showLatest: () => Promise<void>;
  readonly copyLatest: () => Promise<void>;
  readonly showIndexStatus: () => Promise<void>;
  readonly rebuildIndex: () => Promise<void>;
  readonly clearIndex: () => Promise<void>;
  readonly validateChanges: () => Promise<void>;
  readonly showTokenSavingsReport: () => Promise<void>;
  readonly runPerformanceBenchmark: () => Promise<void>;
  readonly importBenchmark: () => Promise<void>;
}

export function registerCommands(context: vscode.ExtensionContext, logger: Logger, refresh: () => void, onConsentChanged: () => Promise<void>, showMcpStatus: () => Promise<void>, ui?: UiCommandHandlers): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.enable, async () => {
      await setConsent(context, 'workspace');
      await onConsentChanged();
      refresh();
      logger.info('consent.enabled', { scope: 'workspace' });
      void vscode.window.showInformationMessage('ContextProvider is enabled for this workspace.');
    }),
    vscode.commands.registerCommand(COMMANDS.disable, async () => {
      await setConsent(context, 'declined');
      await onConsentChanged();
      refresh();
      logger.info('consent.disabled');
    }),
    vscode.commands.registerCommand(COMMANDS.reset, async () => {
      await resetConsent(context);
      await onConsentChanged();
      await ui?.clearIndex();
      refresh();
      logger.info('consent.reset');
      void vscode.window.showInformationMessage('ContextProvider permissions were reset and the local index was cleared.');
    }),
    vscode.commands.registerCommand(COMMANDS.status, () => {
      if (ui) void ui.showIndexStatus();
      else {
        const enabled = vscode.workspace.getConfiguration().get<boolean>(ENABLED_SETTING, false);
        void vscode.window.showInformationMessage(`ContextProvider is ${enabled ? 'enabled' : 'disabled'}.`);
      }
    }),
    vscode.commands.registerCommand(COMMANDS.rebuild, async () => {
      if (ui) await ui.rebuildIndex();
      else void vscode.window.showInformationMessage('Index rebuilding is unavailable.');
    }),
    vscode.commands.registerCommand(COMMANDS.panel, () => {
      if (ui) ui.openPanel();
      else void vscode.window.showInformationMessage('ContextProvider panel is not available.');
    }),
    vscode.commands.registerCommand(COMMANDS.mcpStatus, async () => {
      await onConsentChanged();
      await showMcpStatus();
    }),
    vscode.commands.registerCommand(COMMANDS.showLatest, async () => {
      if (ui) await ui.showLatest();
      else void vscode.window.showInformationMessage('No context preview is available.');
    }),
    vscode.commands.registerCommand(COMMANDS.copyLatest, async () => {
      if (ui) await ui.copyLatest();
      else void vscode.window.showInformationMessage('No context preview is available.');
    }),
    vscode.commands.registerCommand(COMMANDS.validate, async () => {
      if (ui) await ui.validateChanges();
      else void vscode.window.showInformationMessage('Validation is unavailable.');
    }),
    vscode.commands.registerCommand(COMMANDS.tokenSavings, async () => {
      if (ui) await ui.showTokenSavingsReport();
      else void vscode.window.showInformationMessage('Token savings reporting is unavailable.');
    }),
    vscode.commands.registerCommand(COMMANDS.performanceBenchmark, async () => {
      if (ui) await ui.runPerformanceBenchmark();
      else void vscode.window.showInformationMessage('Performance benchmarking is unavailable.');
    }),
    vscode.commands.registerCommand(COMMANDS.importBenchmark, async () => {
      if (ui) await ui.importBenchmark();
      else void vscode.window.showInformationMessage('Benchmark import is unavailable.');
    })
  );
}
