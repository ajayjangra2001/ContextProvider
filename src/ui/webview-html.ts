import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

export function createWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const root = vscode.Uri.joinPath(extensionUri, 'resources', 'webview');
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(root, 'styles.css')).toString();
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(root, 'main.js')).toString();
  const nonce = createNonce();
  const template = fs.readFileSync(path.join(extensionUri.fsPath, 'resources', 'webview', 'index.html'), 'utf8');
  return template
    .replaceAll('{{CSP_SOURCE}}', escapeHtmlAttribute(webview.cspSource))
    .replaceAll('{{NONCE}}', nonce)
    .replaceAll('{{STYLE_URI}}', escapeHtmlAttribute(styleUri))
    .replaceAll('{{SCRIPT_URI}}', escapeHtmlAttribute(scriptUri));
}

function createNonce(): string {
  return randomBytes(24).toString('base64');
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&"'<>]/g, (character) => ({ '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' })[character]!);
}
