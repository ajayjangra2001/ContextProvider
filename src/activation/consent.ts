import * as vscode from 'vscode';
import { CONSENT_KEY, ENABLED_SETTING, SESSION_PROMPTED_KEY } from '../constants';
import type { ConsentState } from '../types';

export type ConsentDecision = Exclude<ConsentState, 'unknown'>;
const choices = ['Enable for this workspace', 'Enable for all workspaces', 'Not now'] as const;

/** Requests permission before any workspace indexing or MCP capability is enabled. */
export async function requestConsent(context: vscode.ExtensionContext): Promise<ConsentDecision> {
  const existing = context.workspaceState.get<ConsentDecision>(CONSENT_KEY);
  if (existing) return existing;
  const globalDecision = context.globalState.get<ConsentDecision>(CONSENT_KEY);
  if (globalDecision === 'global') return globalDecision;
  if (context.workspaceState.get<boolean>(SESSION_PROMPTED_KEY, false)) return 'declined';

  await context.workspaceState.update(SESSION_PROMPTED_KEY, true);
  const selected = await vscode.window.showInformationMessage(
    'ContextProvider needs your permission to work in this workspace.',
    {
      modal: true,
      detail: 'ContextProvider analyzes local workspace files, builds a local index, and exposes selected compact context and MCP tools to GitHub Copilot. It does not upload source code to third-party services. You can disable or reset it later.'
    },
    ...choices
  );

  const decision: ConsentDecision = selected === choices[0] ? 'workspace' : selected === choices[1] ? 'global' : 'declined';
  if (decision === 'global') await context.globalState.update(CONSENT_KEY, decision);
  else await context.workspaceState.update(CONSENT_KEY, decision);
  await vscode.workspace.getConfiguration().update(ENABLED_SETTING, decision !== 'declined', vscode.ConfigurationTarget.Workspace);
  return decision;
}

/** Stores a consent choice and synchronizes the user enabled setting. */
export async function setConsent(context: vscode.ExtensionContext, decision: ConsentDecision): Promise<void> {
  if (decision === 'global') await context.globalState.update(CONSENT_KEY, decision);
  else await context.workspaceState.update(CONSENT_KEY, decision);
  await vscode.workspace.getConfiguration().update(ENABLED_SETTING, decision !== 'declined', vscode.ConfigurationTarget.Workspace);
}

export async function resetConsent(context: vscode.ExtensionContext): Promise<void> {
  await context.workspaceState.update(CONSENT_KEY, undefined);
  await context.globalState.update(CONSENT_KEY, undefined);
  await context.workspaceState.update(SESSION_PROMPTED_KEY, false);
  await vscode.workspace.getConfiguration().update(ENABLED_SETTING, false, vscode.ConfigurationTarget.Workspace);
}

/** Returns the persisted choice, honoring workspace consent before global consent. */
export function getConsentState(context: vscode.ExtensionContext): ConsentState {
  const workspaceDecision = context.workspaceState.get<ConsentDecision>(CONSENT_KEY);
  if (workspaceDecision) return workspaceDecision;
  const globalDecision = context.globalState.get<ConsentDecision>(CONSENT_KEY);
  return globalDecision === 'global' ? globalDecision : 'unknown';
}
