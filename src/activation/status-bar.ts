import * as vscode from 'vscode';

/** Creates the compact activation and consent indicator. */
export function createStatusBarItem(): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.name = 'ContextProvider';
  item.command = 'contextprovider.showIndexStatus';
  return item;
}

export function updateStatusBar(item: vscode.StatusBarItem, enabled: boolean): void {
  item.text = enabled ? '$(database) ContextProvider' : '$(circle-slash) ContextProvider';
  item.tooltip = enabled ? 'ContextProvider is enabled for this workspace' : 'ContextProvider is disabled';
  item.show();
}
