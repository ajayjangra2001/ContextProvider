import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTEXTPROVIDER_RETRIEVAL_WORKFLOW,
  CONTEXTPROVIDER_WORKFLOW_END,
  CONTEXTPROVIDER_WORKFLOW_START,
  copilotInstructionsPath,
  inspectManagedWorkflow,
  primaryWorkspaceTarget,
  removeManagedWorkflow,
  upsertManagedWorkflow,
  workflowSetupBlockReason
} from '../../src/activation/copilot-instructions';

const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-workflow-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('managed Copilot instructions', () => {
  it('creates only the managed workflow in the selected workspace when the file is absent', async () => {
    const root = await workspace();
    expect(await upsertManagedWorkflow(root)).toEqual({ state: 'configured' });
    const content = await fs.readFile(copilotInstructionsPath(root), 'utf8');
    expect(content).toBe(`${CONTEXTPROVIDER_WORKFLOW_START}\n${CONTEXTPROVIDER_RETRIEVAL_WORKFLOW}\n${CONTEXTPROVIDER_WORKFLOW_END}\n`);
    expect(await inspectManagedWorkflow(root)).toEqual({ state: 'unchanged' });
  });

  it('preserves existing instructions and line endings exactly outside the managed block', async () => {
    const root = await workspace();
    const file = copilotInstructionsPath(root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const original = '# Existing rules\r\n\r\nKeep this exact wording.\r\n';
    await fs.writeFile(file, original);

    await upsertManagedWorkflow(root);
    const content = await fs.readFile(file, 'utf8');
    expect(content.startsWith(original)).toBe(true);
    expect(content).toContain(`${CONTEXTPROVIDER_WORKFLOW_START}\r\n## ContextProvider retrieval workflow\r\n`);
    expect(content).not.toContain('\n## ContextProvider retrieval workflow\n');
    expect(content.split(CONTEXTPROVIDER_WORKFLOW_START)).toHaveLength(2);
  });

  it('does not rewrite an unchanged managed block on repeated setup', async () => {
    const root = await workspace();
    await upsertManagedWorkflow(root);
    const file = copilotInstructionsPath(root);
    const fixedTime = new Date('2020-01-01T00:00:00.000Z');
    await fs.utimes(file, fixedTime, fixedTime);
    const before = await fs.stat(file);

    expect(await upsertManagedWorkflow(root)).toEqual({ state: 'unchanged' });

    const after = await fs.stat(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('updates and removes only the managed block', async () => {
    const root = await workspace();
    const file = copilotInstructionsPath(root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '# Before\n\nUnmanaged text.\n');
    await upsertManagedWorkflow(root);
    expect(await upsertManagedWorkflow(root, '## Updated workflow')).toEqual({ state: 'configured' });
    expect(await fs.readFile(file, 'utf8')).toContain('## Updated workflow');

    expect(await removeManagedWorkflow(root)).toEqual({ state: 'removed' });
    expect(await fs.readFile(file, 'utf8')).toBe('# Before\n\nUnmanaged text.\n\n\n');
    expect(await removeManagedWorkflow(root)).toEqual({ state: 'absent' });
  });

  it('does not rewrite ambiguous or duplicate markers', async () => {
    const root = await workspace();
    const file = copilotInstructionsPath(root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const original = `User text\n${CONTEXTPROVIDER_WORKFLOW_START}\n${CONTEXTPROVIDER_WORKFLOW_START}\n`;
    await fs.writeFile(file, original);

    expect(await upsertManagedWorkflow(root)).toMatchObject({ state: 'blocked' });
    expect(await removeManagedWorkflow(root)).toMatchObject({ state: 'blocked' });
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('reports read-only target failures without changing instructions', async () => {
    const root = await workspace();
    const file = copilotInstructionsPath(root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '# User-owned instructions\n');
    await fs.chmod(file, 0o444);
    try {
      expect(await upsertManagedWorkflow(root)).toMatchObject({ state: 'failed', reason: 'The instructions file is read-only.' });
      expect(await fs.readFile(file, 'utf8')).toBe('# User-owned instructions\n');
    } finally {
      await fs.chmod(file, 0o644);
    }
  });

  it('does not follow a .github symlink outside the selected workspace', async () => {
    const root = await workspace();
    const other = await workspace();
    const externalFile = copilotInstructionsPath(other);
    await fs.mkdir(path.dirname(externalFile), { recursive: true });
    await fs.writeFile(externalFile, 'external\n');
    await fs.symlink(path.dirname(externalFile), path.join(root, '.github'), 'junction');

    expect(await upsertManagedWorkflow(root)).toMatchObject({ state: 'failed' });
    expect(await fs.readFile(externalFile, 'utf8')).toBe('external\n');
  });

  it('does not touch unrelated workspace JSONC configuration', async () => {
    const root = await workspace();
    const settings = path.join(root, '.vscode', 'settings.json');
    await fs.mkdir(path.dirname(settings), { recursive: true });
    const original = '{\n  // retain this comment\n  "editor.tabSize": 2\n}\n';
    await fs.writeFile(settings, original);

    await upsertManagedWorkflow(root);

    expect(await fs.readFile(settings, 'utf8')).toBe(original);
  });

  it('targets only the selected workspace root in a multi-root scenario', async () => {
    const selected = await workspace();
    const unrelated = await workspace();

    await upsertManagedWorkflow(selected);

    expect(await fs.readFile(copilotInstructionsPath(selected), 'utf8')).toContain(CONTEXTPROVIDER_RETRIEVAL_WORKFLOW);
    await expect(fs.access(copilotInstructionsPath(unrelated))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('blocks setup when disabled, untrusted, unconsented, or MCP registration fails', () => {
    expect(workflowSetupBlockReason({ trusted: true, enabled: false, consented: true, registrationState: 'registered' })).toContain('MCP unavailable or blocked');
    expect(workflowSetupBlockReason({ trusted: false, enabled: true, consented: true, registrationState: 'registered' })).toContain('Workspace Trust');
    expect(workflowSetupBlockReason({ trusted: true, enabled: true, consented: false, registrationState: 'registered' })).toContain('MCP unavailable or blocked');
    expect(workflowSetupBlockReason({ trusted: true, enabled: true, consented: true, registrationState: 'error' })).toContain('provider registration failed');
    expect(workflowSetupBlockReason({ trusted: true, enabled: true, consented: true, registrationState: 'registered' })).toBeUndefined();
  });

  it('makes primary-root selection explicit for multi-root setup', async () => {
    const first = await workspace();
    const second = await workspace();
    expect(primaryWorkspaceTarget([
      { uri: { fsPath: first }, name: 'primary' },
      { uri: { fsPath: second }, name: 'secondary' }
    ])).toEqual({ root: first, name: 'primary', folderCount: 2 });
  });
});
