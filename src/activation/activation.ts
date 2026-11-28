import type { Disposable } from 'vscode';
import type { ConsentState, IndexStatus } from '../types';
import { MCP_SERVER_PROVIDER_ID } from '../constants';
import type { CancellationTokenLike } from '../utils/cancellation';

export type McpRegistrationState = 'unsupported' | 'unregistered' | 'registered' | 'error';
export type McpProcessState = 'not-started' | 'available-on-demand' | 'unavailable';
export interface McpIntegrationStatus {
  readonly consentState: ConsentState;
  readonly indexStatus: IndexStatus;
  readonly registrationState: McpRegistrationState;
  readonly serverProcessState: McpProcessState;
  readonly availableTools: readonly string[];
  readonly error?: string;
}
export interface McpActivationDependencies {
  readonly supportsMcp: boolean;
  readonly getConsentState: () => Promise<ConsentState>;
  readonly persistConsent: (granted: boolean) => Promise<void>;
  readonly getIndexStatus: () => Promise<IndexStatus>;
  readonly ensureIndexed: (token: CancellationTokenLike) => Promise<void>;
  readonly prepareServer: () => Promise<void>;
  readonly registerProvider: () => Disposable;
  readonly onError?: (event: string, error: unknown) => void;
  readonly onStatusChanged?: () => void;
}

export const CONTEXTPROVIDER_TOOLS = [
  'search_code', 'get_symbol_graph', 'get_architecture_rules',
  'find_reusable_components', 'find_similar_implementations', 'find_test_evidence',
  'understand_project', 'plan_feature', 'diagnose_bug', 'get_change_impact'
] as const;

/** Keeps the provider absent without consent and publishes definitions only after indexing. */
export class ActivationManager implements Disposable {
  private provider: Disposable | undefined;
  private generation = 0;
  private cancellation: MutableCancellation | undefined;
  private statusValue: McpIntegrationStatus = {
    consentState: 'unknown', indexStatus: { state: 'not-initialized', indexedFiles: 0 },
    registrationState: 'unregistered', serverProcessState: 'not-started', availableTools: CONTEXTPROVIDER_TOOLS
  };

  public constructor(private readonly dependencies: McpActivationDependencies) {
    if (!dependencies.supportsMcp) this.statusValue = { ...this.statusValue, registrationState: 'unsupported' };
  }
  public get status(): McpIntegrationStatus { return this.statusValue; }
  public refreshDefinitions(): void { this.dependencies.onStatusChanged?.(); }

  public async sync(forceRetry = false): Promise<void> {
    const generation = ++this.generation;
    this.cancellation?.cancel();
    this.cancellation = undefined;
    try {
      const consentState = await this.dependencies.getConsentState();
      if (generation !== this.generation) return;
      const consent = consentState === 'workspace' || consentState === 'global';
      await this.dependencies.persistConsent(consent);
      if (generation !== this.generation) return;
      if (!consent) {
        this.removeProvider();
        this.setStatus({ consentState, indexStatus: await this.dependencies.getIndexStatus(), registrationState: this.dependencies.supportsMcp ? 'unregistered' : 'unsupported', serverProcessState: 'not-started', availableTools: CONTEXTPROVIDER_TOOLS });
        return;
      }
      if (!this.dependencies.supportsMcp) {
        this.setStatus({ ...this.statusValue, consentState, registrationState: 'unsupported', serverProcessState: 'unavailable', error: 'This VS Code version does not support extension MCP providers.' });
        return;
      }
      if (this.statusValue.registrationState === 'error' && !forceRetry) return;
      let indexStatus = await this.dependencies.getIndexStatus();
      if (indexStatus.state !== 'ready') {
        const cancellation = new MutableCancellation();
        this.cancellation = cancellation;
        await this.dependencies.ensureIndexed(cancellation);
        if (generation !== this.generation || cancellation.isCancellationRequested) return;
        indexStatus = await this.dependencies.getIndexStatus();
      }
      if (indexStatus.state !== 'ready') throw new Error('The workspace index did not become ready after indexing.');
      await this.dependencies.prepareServer();
      if (generation !== this.generation) return;
      if (!this.provider) this.provider = this.dependencies.registerProvider();
      this.setStatus({ consentState, indexStatus, registrationState: 'registered', serverProcessState: 'available-on-demand', availableTools: CONTEXTPROVIDER_TOOLS });
    } catch (error) {
      if (generation !== this.generation) return;
      this.removeProvider();
      this.dependencies.onError?.('mcp.activation.failed', error);
      const consentState = await this.dependencies.getConsentState().catch(() => 'unknown' as const);
      const indexStatus = await this.dependencies.getIndexStatus().catch(() => ({ state: 'error', indexedFiles: 0, errorCode: 'STATUS_FAILED' } as const));
      this.setStatus({ consentState, indexStatus, registrationState: 'error', serverProcessState: 'unavailable', availableTools: CONTEXTPROVIDER_TOOLS, error: safeMessage(error) });
    }
  }

  public dispose(): void {
    this.generation += 1;
    this.cancellation?.cancel();
    this.cancellation = undefined;
    this.removeProvider();
    this.statusValue = { ...this.statusValue, registrationState: this.dependencies.supportsMcp ? 'unregistered' : 'unsupported', serverProcessState: 'not-started' };
  }

  private removeProvider(): void { this.provider?.dispose(); this.provider = undefined; }
  private setStatus(status: McpIntegrationStatus): void { this.statusValue = status; this.dependencies.onStatusChanged?.(); }
}

class MutableCancellation implements CancellationTokenLike { public isCancellationRequested = false; public cancel(): void { this.isCancellationRequested = true; } }
function safeMessage(error: unknown): string { return error instanceof Error ? error.message : 'Unknown activation error.'; }
export const MCP_REGISTRATION_ID = MCP_SERVER_PROVIDER_ID;
