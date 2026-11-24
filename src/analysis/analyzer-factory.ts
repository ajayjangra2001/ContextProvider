import type * as vscode from 'vscode';
import type { FileAnalysis } from '../types';

/** Analyzes a VS Code document and observes its cancellation token. */
export interface LanguageAnalyzer {
  readonly languageId: string;
  canAnalyze(uri: vscode.Uri): boolean;
  analyze(document: vscode.TextDocument, cancellationToken: vscode.CancellationToken): Promise<FileAnalysis>;
}

/** Selects an analyzer for a resource without defining analyzer behavior. */
export interface AnalyzerFactory {
  forUri(uri: vscode.Uri): LanguageAnalyzer | undefined;
  readonly supportedLanguageIds: readonly string[];
}
