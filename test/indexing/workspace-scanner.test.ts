import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceScanner } from '../../src/indexing/workspace-scanner';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-scan-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('WorkspaceScanner', () => {
  it('respects gitignore, contextproviderignore, default exclusions, and binary detection', async () => {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, '.gitignore'), 'ignored.log\nsecret-dir/\n');
    await writeFile(path.join(root, '.contextproviderignore'), 'private/**\n');
    await writeFile(path.join(root, 'src', 'main.ts'), 'export const answer = 42;\n');
    await writeFile(path.join(root, 'ignored.log'), 'ignore me');
    await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'dependency');
    await writeFile(path.join(root, 'app.min.js'), 'minified');
    await writeFile(path.join(root, 'bundle.map'), '{}');
    await writeFile(path.join(root, 'image.bin'), Buffer.from([0, 1, 2, 3]));
    await mkdir(path.join(root, 'private'), { recursive: true });
    await mkdir(path.join(root, 'src', 'nested'), { recursive: true });
    await writeFile(path.join(root, 'src', '.gitignore'), '*.log\n');
    await writeFile(path.join(root, 'src', 'nested', '.gitignore'), '!keep.log\n');
    await writeFile(path.join(root, 'src', 'nested', 'keep.log'), 'nested override');
    await writeFile(path.join(root, 'src', 'nested', 'drop.log'), 'nested ignored');
    await writeFile(path.join(root, 'private', 'data.py'), 'password = "not indexed"');

    const result = await new WorkspaceScanner().scanRoot(root);
    const paths = result.files.map((file) => file.workspaceRelativePath);
    expect(paths).toContain('src/main.ts');
    expect(paths).toContain('src/nested/keep.log');
    expect(paths).not.toContain('src/nested/drop.log');
    expect(paths).not.toContain('ignored.log');
    expect(paths).not.toContain('node_modules/pkg/index.js');
    expect(paths).not.toContain('app.min.js');
    expect(paths).not.toContain('bundle.map');
    expect(paths).not.toContain('image.bin');
    expect(paths).not.toContain('private/data.py');
    expect(result.files.find((file) => file.path === 'src/main.ts')).toMatchObject({
      fileName: 'main.ts', extension: '.ts', languageId: 'typescript',
      absolutePath: path.join(root, 'src', 'main.ts'), workspaceRelativePath: 'src/main.ts'
    });
    expect(JSON.stringify(result.files)).not.toContain('answer = 42');
  });

  it('applies include, exclude, file-size, and maximum-file limits', async () => {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'a.ts'), 'small');
    await writeFile(path.join(root, 'src', 'b.ts'), 'x'.repeat(2 * 1024));
    await writeFile(path.join(root, 'src', 'c.py'), 'outside include patterns');

    const result = await new WorkspaceScanner({
      includePatterns: ['src/**/*.ts'], excludePatterns: ['**/b.ts'], maxFileSizeKb: 1, maxFiles: 1
    }).scanRoot(root);
    expect(result.files.map((file) => file.path)).toEqual(['src/a.ts']);

    const sizeLimited = await new WorkspaceScanner({ maxFileSizeKb: 3 }).scanRoot(root);
    expect(sizeLimited.files.some((file) => file.path === 'src/b.ts')).toBe(true);
    const oversizedSkipped = await new WorkspaceScanner({ maxFileSizeKb: 1 }).scanRoot(root);
    expect(oversizedSkipped.files.some((file) => file.path === 'src/b.ts')).toBe(false);

    const maxLimited = await new WorkspaceScanner({ maxFiles: 1 }).scanRoot(root);
    expect(maxLimited.files).toHaveLength(1);
    expect(maxLimited.truncated).toBe(true);
  });

  it('checks cancellation between batches and stops without returning a partial success', async () => {
    await mkdir(path.join(root, 'files'), { recursive: true });
    await Promise.all(Array.from({ length: 20 }, (_, index) => writeFile(path.join(root, 'files', `${index}.txt`), 'small')));
    let cancelled = false;
    const scanner = new WorkspaceScanner({ batchSize: 2, onBatch: () => { cancelled = true; } });
    await expect(scanner.scanRoot(root, { get isCancellationRequested() { return cancelled; } })).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
  });

  it('collects a content hash and metadata only', async () => {
    await writeFile(path.join(root, 'readme.md'), '# Local only');
    const [file] = (await new WorkspaceScanner().scanRoot(root)).files;
    expect(file?.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(file?.sizeBytes).toBe(Buffer.byteLength('# Local only'));
    expect(file).not.toHaveProperty('content');
    expect(file?.lastModifiedAt).toBeTruthy();
    expect(file?.indexedAt).toBeTruthy();
  });

  it('excludes secret paths and dependency lock files unless explicitly enabled', async () => {
    await mkdir(path.join(root, 'secrets'), { recursive: true });
    await writeFile(path.join(root, '.env'), 'API_KEY=secret');
    await writeFile(path.join(root, '.env.production'), 'TOKEN=secret');
    await writeFile(path.join(root, 'secrets', 'credentials.json'), '{}');
    await writeFile(path.join(root, 'identity.pem'), 'private key material');
    await writeFile(path.join(root, 'package-lock.json'), '{}');
    await writeFile(path.join(root, 'src.ts'), 'const value = 1;');
    const result = await new WorkspaceScanner().scanRoot(root);
    expect(result.files.map((file) => file.path)).toEqual(['src.ts']);
    const withLock = await new WorkspaceScanner({ includeLockFiles: true }).scanRoot(root);
    expect(withLock.files.map((file) => file.path)).toContain('package-lock.json');
    expect(withLock.files.map((file) => file.path)).not.toContain('.env');
  });

  it('keeps large scans bounded by file count and stores metadata rather than contents', async () => {
    const directory = path.join(root, 'many');
    await mkdir(directory, { recursive: true });
    await Promise.all(Array.from({ length: 160 }, (_, index) => writeFile(path.join(directory, `${index}.ts`), `export const item${index} = ${index};`)));
    const result = await new WorkspaceScanner({ maxFiles: 40, batchSize: 8 }).scanRoot(root);
    expect(result.files).toHaveLength(40);
    expect(result.truncated).toBe(true);
    expect(result.files.every((file) => !Object.hasOwn(file, 'content'))).toBe(true);
    expect(JSON.stringify(result.files)).not.toContain('export const item');
  });
});
