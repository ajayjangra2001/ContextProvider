import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchitectureRules, BUILT_IN_ARCHITECTURE_RULES } from '../../src/analysis/architecture-rules';
import type { DependencyEdge, ImportRecord, SymbolRecord } from '../../src/types';

let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; });
describe('ArchitectureRules', () => {
  it('loads and validates configurable rules and reports violations', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'contextprovider-rules-'));
    await mkdir(path.join(root, '.contextprovider'), { recursive: true });
    await writeFile(path.join(root, '.contextprovider', 'rules.json'), JSON.stringify({ version: 1, rules: [
      { id: 'no-db-ui', name: 'UI cannot import DB', description: 'boundaries', kind: 'layer-boundaries', severity: 'error', enabled: true, sourceLayer: 'ui', targetLayer: 'database' },
      { id: 'name', name: 'Pascal case', description: 'naming', kind: 'naming-conventions', severity: 'warning', enabled: true, requiredPattern: '^[A-Z]', symbolKind: 'class' }
    ] }));
    const rules = new ArchitectureRules([], { includeBuiltIns: false });
    await rules.load(root);
    const edges: DependencyEdge[] = [{ fromPath: 'src/ui/View.ts', toPath: 'src/database/Db.ts', kind: 'import', symbolNames: [] }];
    const symbols: SymbolRecord[] = [{ id: 's', filePath: 'src/domain/model.ts', name: 'model', qualifiedName: 'model', kind: 'class', languageId: 'typescript', location: { path: 'src/domain/model.ts', startLine: 2, startColumn: 0, endLine: 2, endColumn: 1 }, exported: false, decorators: [], dependencies: [], testRelationships: [] }];
    const found = rules.evaluate({ dependencyEdges: edges, symbols });
    expect(found.map((item) => item.ruleId)).toEqual(['name', 'no-db-ui']);
    await writeFile(path.join(root, '.contextprovider', 'rules.json'), JSON.stringify({ version: 9, rules: [] }));
    await expect(rules.load(root)).rejects.toMatchObject({ code: 'INDEXING_FAILED' });
  });

  it('passes clean inputs and leaves generic built-ins opt-in', () => {
    const builtIns = new ArchitectureRules();
    expect(BUILT_IN_ARCHITECTURE_RULES).toHaveLength(4);
    expect(builtIns.evaluate({ imports: [] })).toEqual([]);
    const configured: ImportRecord = { sourcePath: 'src/domain/item.ts', specifier: '../services/item', importedNames: ['ItemService'], isTypeOnly: false, location: { path: 'src/domain/item.ts', startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 } };
    const rules = new ArchitectureRules([{ id: 'allow-service', name: 'domain imports service', description: '', kind: 'required-imports', severity: 'error', enabled: true, fromPattern: 'src/domain/**', requiredPattern: '../services/**' }], { includeBuiltIns: false });
    expect(rules.evaluate({ imports: [configured] })).toEqual([]);
  });
});
