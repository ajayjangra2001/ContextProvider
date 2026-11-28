import { describe, expect, it } from 'vitest';
import { COMMANDS, EXTENSION_ID } from '../src/constants';
import { ActivationManager, CONTEXTPROVIDER_TOOLS, type McpActivationDependencies } from '../src/activation/activation';
import type { ConsentState, IndexStatus } from '../src/types';

describe('extension foundation', () => {
  it('uses a stable extension command namespace', () => {
    expect(EXTENSION_ID).toBe('contextprovider');
    expect(Object.values(COMMANDS).every((command) => command.startsWith(`${EXTENSION_ID}.`))).toBe(true);
  });

  it('registers the integration status command', () => {
    expect(Object.keys(COMMANDS)).toEqual(['enable', 'disable', 'reset', 'status', 'rebuild', 'panel', 'mcpStatus', 'showLatest', 'copyLatest', 'validate', 'tokenSavings', 'performanceBenchmark', 'importBenchmark']);
  });
});

function fixture(
  initialConsent: ConsentState,
  prepareServer: () => Promise<void> = async () => undefined,
  registerProvider?: () => { dispose: () => void }
) {
  let consent = initialConsent;
  let registrations = 0;
  let disposals = 0;
  let indexing = 0;
  const dependencies: McpActivationDependencies = {
    supportsMcp: true,
    getConsentState: async () => consent,
    persistConsent: async (granted) => { if (!granted && consent === 'unknown') return; },
    getIndexStatus: async (): Promise<IndexStatus> => indexing ? { state: 'ready', indexedFiles: 3 } : { state: 'not-initialized', indexedFiles: 0 },
    ensureIndexed: async () => { indexing += 1; },
    prepareServer,
    registerProvider: () => {
      registrations += 1;
      const registration = registerProvider?.() ?? { dispose: () => undefined };
      return { dispose: () => { disposals += 1; registration.dispose(); } };
    }
  };
  const manager = new ActivationManager(dependencies);
  return { manager, setConsent: (state: ConsentState) => { consent = state; }, counts: () => ({ registrations, disposals, indexing }) };
}

describe('MCP activation lifecycle', () => {
  it('does not register when consent is denied', async () => {
    const test = fixture('declined');
    await test.manager.sync();
    expect(test.counts().registrations).toBe(0);
    expect(test.manager.status.consentState).toBe('declined');
  });

  it('indexes and registers after consent is granted', async () => {
    const test = fixture('workspace');
    await test.manager.sync();
    expect(test.counts()).toMatchObject({ registrations: 1, indexing: 1 });
    expect(test.manager.status.availableTools).toEqual(CONTEXTPROVIDER_TOOLS);
  });

  it('disables and removes registration when consent is revoked', async () => {
    const test = fixture('workspace');
    await test.manager.sync();
    test.setConsent('declined');
    await test.manager.sync();
    expect(test.counts().disposals).toBe(1);
    expect(test.manager.status.registrationState).toBe('unregistered');
  });

  it('handles a server entry startup preparation failure safely', async () => {
    const test = fixture('workspace', async () => { throw new Error('entry missing'); });
    await test.manager.sync();
    expect(test.counts().registrations).toBe(0);
    expect(test.manager.status.registrationState).toBe('error');
    expect(test.manager.status.serverProcessState).toBe('unavailable');
  });

  it('does not retry a blocked MCP registration automatically but allows an explicit retry', async () => {
    let attempts = 0;
    const test = fixture('workspace', async () => undefined, () => {
      attempts += 1;
      if (attempts === 1) throw new Error('registration blocked by policy');
      return { dispose: () => undefined };
    });

    await test.manager.sync();
    expect(test.manager.status.registrationState).toBe('error');
    await test.manager.sync();
    expect(attempts).toBe(1);
    await test.manager.sync(true);
    expect(attempts).toBe(2);
    expect(test.manager.status.registrationState).toBe('registered');
  });
});
