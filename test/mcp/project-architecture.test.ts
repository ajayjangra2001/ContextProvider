import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyIndex } from '../../src/indexing/index-serializer';
import { buildProjectArchitectureResponse } from '../../src/mcp/project-architecture';
import { UnderstandProjectInputSchema } from '../../src/mcp/tool-schemas';
import type { FileRecord, SymbolRecord } from '../../src/types';

const roots: string[] = [];

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextprovider-architecture-'));
  roots.push(root);
  return root;
}

function file(pathValue: string): FileRecord {
  const extension = path.posix.extname(pathValue);
  return {
    path: pathValue,
    absolutePath: pathValue,
    workspaceRelativePath: pathValue,
    fileName: path.posix.basename(pathValue),
    extension,
    languageId: extension === '.ts' ? 'typescript' : extension === '.cs' ? 'csharp' : extension === '.md' ? 'markdown' : extension === '.xml' || extension === '.csproj' || extension === '.slnx' ? 'xml' : 'plaintext',
    contentHash: 'fixture-hash',
    sizeBytes: 32,
    lastModifiedAt: new Date(0).toISOString(),
    indexedAt: new Date(0).toISOString(),
    isGenerated: false
  };
}

function symbol(id: string, filePath: string, name: string): SymbolRecord {
  return {
    id,
    filePath,
    name,
    qualifiedName: name,
    kind: 'function',
    languageId: 'typescript',
    location: { path: filePath, startLine: 1, startColumn: 0, endLine: 2, endColumn: 1 },
    exported: true,
    decorators: [],
    dependencies: [],
    testRelationships: []
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('verified project architecture brief', () => {
  it('separates conflicting documentation from code and reports multiple verified hosts', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'apps', 'api', 'dist'), { recursive: true });
    await fs.mkdir(path.join(root, 'apps', 'worker', 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, 'README.md'), '# Architecture\nThe API entry point is `apps/api/old-server.js`.\n');
    await fs.writeFile(path.join(root, 'apps', 'api', 'package.json'), '{"main":"dist/server.js"}');
    await fs.writeFile(path.join(root, 'apps', 'api', 'dist', 'server.js'), 'exports.main = () => {};');
    await fs.writeFile(path.join(root, 'apps', 'worker', 'package.json'), '{"main":"dist/worker.js"}');
    await fs.writeFile(path.join(root, 'apps', 'worker', 'dist', 'worker.js'), 'exports.main = () => {};');

    const snapshot = emptyIndex();
    snapshot.files = Object.fromEntries([
      'README.md',
      'apps/api/package.json', 'apps/api/dist/server.js',
      'apps/worker/package.json', 'apps/worker/dist/worker.js'
    ].map((item) => [item, file(item)]));
    snapshot.symbols = {
      api: symbol('api', 'apps/api/dist/server.js', 'main'),
      worker: symbol('worker', 'apps/worker/dist/worker.js', 'main')
    };
    snapshot.callEdges = {
      apiFlow: {
        callerSymbolId: 'api', calleeSymbolId: 'worker', calleeName: 'main', isResolved: true,
        location: { path: 'apps/api/dist/server.js', startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 }
      }
    };

    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'startup flow' }));
    const brief = response.data.architectureBrief as {
      documentationDescribed: { claim: string; evidenceIndex: number }[];
      codeObserved: {
        declaredEntryPoints: { path: string; evidenceIndices: number[] }[];
        observedCallFlows: unknown[];
        documentationConflicts: { documentedPaths: string[]; documentationEvidenceIndex: number; observedEntryPointIndices: number[] }[];
      };
      multiplePlausibleHosts: boolean;
      plausibleHostProjectCount: number;
    };
    expect(brief.documentationDescribed[0]?.claim).toContain('old-server.js');
    expect(brief.multiplePlausibleHosts).toBe(true);
    expect(brief.plausibleHostProjectCount).toBe(2);
    expect(brief.codeObserved.declaredEntryPoints).toHaveLength(2);
    expect(brief.codeObserved.observedCallFlows.length).toBeGreaterThan(0);
    expect(brief.codeObserved.documentationConflicts[0]?.documentedPaths).toEqual(['apps/api/old-server.js']);
    expect(brief.codeObserved.documentationConflicts[0]?.observedEntryPointIndices).toHaveLength(4);
    expect(response.evidence[brief.documentationDescribed[0]!.evidenceIndex]?.evidenceType).toBe('documentation');
  });

  it('reports missing architecture documentation and bounds output for a large index', async () => {
    const root = await fixture();
    const snapshot = emptyIndex();
    const symbols: Record<string, SymbolRecord> = {};
    for (let index = 0; index < 5_000; index += 1) {
      const current = symbol(`symbol-${index}`, `src/module-${index % 80}/file-${index}.ts`, `function${index}`);
      symbols[current.id] = current;
    }
    snapshot.symbols = symbols;
    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'architecture' }));
    const brief = response.data.architectureBrief as {
      documentationDescribed: unknown[];
      unknowns: string[];
      codeObserved: { dotnetProjectCoverage: { status: string; discoveredProjectCount: number | null; analyzedProjectCount: number | null } };
    };
    expect(brief.documentationDescribed).toEqual([]);
    expect(brief.unknowns).toContain('No bounded architecture section was found in the indexed documentation files.');
    expect(brief.codeObserved.dotnetProjectCoverage).toMatchObject({
      status: 'unknown',
      discoveredProjectCount: null,
      analyzedProjectCount: null
    });
    expect(response.summary).toContain('.NET project discovery unknown');
    expect(response.summary).not.toContain('0 discovered project(s)');
    expect(Buffer.byteLength(JSON.stringify(response), 'utf8')).toBeLessThan(30_000);
    expect(response.data.truncated).toBe(true);
  });

  it('discovers solution projects, project references, analyzed C# files, verified hosts, and entry-point candidates', async () => {
    const root = await fixture();
    const files = [
      'Repo.sln',
      'README.md',
      'src/Web/Web.csproj',
      'src/Web/Program.cs',
      'src/Core/Core.csproj',
      'src/Core/Core.cs',
      'src/Worker/Worker.csproj',
      'src/Worker/Program.cs'
    ];
    await fs.mkdir(path.join(root, 'src', 'Web'), { recursive: true });
    await fs.mkdir(path.join(root, 'src', 'Core'), { recursive: true });
    await fs.mkdir(path.join(root, 'src', 'Worker'), { recursive: true });
    await fs.writeFile(path.join(root, 'Repo.sln'), [
      'Microsoft Visual Studio Solution File, Format Version 12.00',
      'Project("{FAKE}") = "Web", "src\\Web\\Web.csproj", "{WEB}"',
      'Project("{FAKE}") = "Core", "src\\Core\\Core.csproj", "{CORE}"',
      'Project("{FAKE}") = "Worker", "src\\Worker\\Worker.csproj", "{WORKER}"'
    ].join('\n'));
    await fs.writeFile(path.join(root, 'README.md'), '# Architecture\nThe entry point is `src/Worker/Program.cs`. Authentication is always enforced by the application.\n');
    await fs.writeFile(path.join(root, 'src', 'Web', 'Web.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web">\n<ItemGroup>\n<ProjectReference Include="../Core/Core.csproj" />\n</ItemGroup>\n</Project>');
    await fs.writeFile(path.join(root, 'src', 'Web', 'Program.cs'), 'var builder = WebApplication.CreateBuilder(args);\nvar app = builder.Build();\napp.MapGet("/", () => "ok");\napp.Run();');
    await fs.writeFile(path.join(root, 'src', 'Core', 'Core.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />');
    await fs.writeFile(path.join(root, 'src', 'Core', 'Core.cs'), 'public interface ICoreService { }');
    await fs.writeFile(path.join(root, 'src', 'Worker', 'Worker.csproj'), '<Project Sdk="Microsoft.NET.Sdk">\n<PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>\n</Project>');
    await fs.writeFile(path.join(root, 'src', 'Worker', 'Program.cs'), '// WebApplication.CreateBuilder(args) is mentioned only in this comment.\nConsole.WriteLine("worker start");');

    const snapshot = emptyIndex();
    snapshot.files = Object.fromEntries(files.map((item) => [item, file(item)]));
    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'architecture' }));
    const brief = response.data.architectureBrief as {
      documentationDescribed: { claim: string }[];
      claimClassification: { documentationDescribed: string };
      codeObserved: {
        dotnetProjectCoverage: {
          status: string;
          discoveredProjectCount: number;
          analyzedProjectCount: number | null;
          analysisCoverage: string;
          indexedCSharpFileCount: number;
          solutions: { projectPaths: { path: string; evidenceIndex?: number }[] }[];
          discoveredProjects: { path: string; executableIndicator: string; solutionMembership: string; references: { path: string; evidenceIndex: number }[] }[];
          verifiedEntryPoints: { project: string; path: string; evidenceRole: string; claimConfidence: string; evidenceIndex: number }[];
          candidateEntryPoints: { project: string; path: string; evidenceRole: string }[];
          hostObservations: { project: string; path: string; role: string; status: string; responsibilities: { name: string; evidenceIndex: number }[] }[];
          primaryApplicationHost: { status: string };
          repositoryCoverage: string;
        };
        documentationConflicts: { documentedPaths: string[]; observedEntryPointIndices: number[] }[];
      };
      unknowns: string[];
      multiplePlausibleHosts: boolean;
    };
    const coverage = brief.codeObserved.dotnetProjectCoverage;
    expect(coverage.status).toBe('partial');
    expect(coverage.discoveredProjectCount).toBe(3);
    expect(coverage.analyzedProjectCount).toBeNull();
    expect(coverage.analysisCoverage).toContain('unknown');
    expect(coverage.indexedCSharpFileCount).toBe(3);
    expect(coverage.solutions[0]?.projectPaths.map((item) => item.path)).toContain('src/Web/Web.csproj');
    const projectReference = coverage.discoveredProjects.find((project) => project.path === 'src/Web/Web.csproj')?.references[0];
    expect(projectReference?.path).toBe('src/Core/Core.csproj');
    expect(response.evidence[projectReference?.evidenceIndex ?? -1]).toMatchObject({ path: 'src/Web/Web.csproj', startLine: 3, evidenceType: 'dependency' });
    expect(coverage.verifiedEntryPoints).toHaveLength(1);
    expect(coverage.verifiedEntryPoints[0]).toMatchObject({
      path: 'src/Web/Program.cs',
      evidenceRole: 'claim-support',
      claimConfidence: 'verified'
    });
    expect(coverage.candidateEntryPoints[0]).toMatchObject({ path: 'src/Worker/Program.cs', evidenceRole: 'symbol-location' });
    expect(coverage.hostObservations[0]).toMatchObject({ path: 'src/Web/Program.cs', role: 'web-host', status: 'verified' });
    expect(coverage.hostObservations[0]?.responsibilities.map((item) => item.name)).toContain('route registration');
    expect(coverage.primaryApplicationHost.status).toBe('not-established');
    expect(brief.multiplePlausibleHosts).toBe(true);
    expect(brief.documentationDescribed[0]?.claim).toContain('src/Worker/Program.cs');
    expect(brief.documentationDescribed[0]?.claim).toContain('Authentication is always enforced');
    expect(brief.codeObserved.documentationConflicts[0]?.documentedPaths).toEqual(['src/Worker/Program.cs']);
    expect(brief.codeObserved.documentationConflicts[0]?.observedEntryPointIndices.length).toBeGreaterThan(0);
    expect(brief.claimClassification.documentationDescribed).toContain('does not establish runtime enforcement');
    expect(JSON.stringify(brief.codeObserved)).not.toContain('Authentication is always enforced');
    expect(coverage.repositoryCoverage).toContain('unknown');
    expect(brief.unknowns).toContain('Repository-wide project coverage is unknown because the persisted index does not retain scanner exclusions or initial-scan truncation state.');
  });

  it('reports the bounded health-route role without selecting a primary host', async () => {
    const root = await fixture();
    const paths = [
      'Repo.sln',
      'apps/api/Api.csproj', 'apps/api/Program.cs',
      'apps/health/Health.csproj', 'apps/health/Program.cs',
      'apps/worker/Worker.csproj', 'apps/worker/Program.cs',
      'libs/Core/Core.csproj', 'libs/Core/Core.cs'
    ];
    for (const directory of ['apps/api', 'apps/health', 'apps/worker', 'libs/Core']) {
      await fs.mkdir(path.join(root, ...directory.split('/')), { recursive: true });
    }
    await fs.writeFile(path.join(root, 'Repo.sln'), [
      'Microsoft Visual Studio Solution File, Format Version 12.00',
      'Project("{FAKE}") = "Api", "apps\\api\\Api.csproj", "{API}"',
      'Project("{FAKE}") = "Health", "apps\\health\\Health.csproj", "{HEALTH}"',
      'Project("{FAKE}") = "Worker", "apps\\worker\\Worker.csproj", "{WORKER}"',
      'Project("{FAKE}") = "Core", "libs\\Core\\Core.csproj", "{CORE}"'
    ].join('\n'));
    await fs.writeFile(path.join(root, 'apps', 'api', 'Api.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web">\n<ItemGroup><ProjectReference Include="../../libs/Core/Core.csproj" /></ItemGroup>\n</Project>');
    await fs.writeFile(path.join(root, 'apps', 'api', 'Program.cs'), [
      'var builder = WebApplication.CreateBuilder(args);',
      'builder.Services.AddDbContext<AppContext>();',
      'builder.Services.AddScoped<IJobService, JobService>();',
      'var app = builder.Build();',
      'app.MapControllers();',
      'app.Run();'
    ].join('\n'));
    await fs.writeFile(path.join(root, 'apps', 'health', 'Health.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web" />');
    await fs.writeFile(path.join(root, 'apps', 'health', 'Program.cs'), [
      'var builder = WebApplication.CreateBuilder(args);',
      'var app = builder.Build();',
      'app.MapGet("/health", () => "ok");',
      'app.Run();'
    ].join('\n'));
    await fs.writeFile(path.join(root, 'apps', 'worker', 'Worker.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Worker" />');
    await fs.writeFile(path.join(root, 'apps', 'worker', 'Program.cs'), 'Host.CreateDefaultBuilder(args).Build().Run();');
    await fs.writeFile(path.join(root, 'libs', 'Core', 'Core.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Library</OutputType></PropertyGroup></Project>');
    await fs.writeFile(path.join(root, 'libs', 'Core', 'Core.cs'), 'public interface ICoreService { }');

    const snapshot = emptyIndex();
    snapshot.files = Object.fromEntries(paths.map((item) => [item, file(item)]));
    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'architecture' }));
    const coverage = (response.data.architectureBrief as {
      codeObserved: { dotnetProjectCoverage: {
        discoveredProjects: { path: string; projectKind: string; solutionMembership: string }[];
        hostObservations: { project: string; role: string; status: string; responsibilities: { name: string; evidenceIndex: number }[] }[];
        primaryApplicationHost: { status: string };
      } };
    }).codeObserved.dotnetProjectCoverage;

    expect(coverage.discoveredProjects).toHaveLength(4);
    expect(coverage.discoveredProjects.every((project) => project.solutionMembership === 'listed')).toBe(true);
    expect(coverage.discoveredProjects.find((project) => project.path === 'libs/Core/Core.csproj')?.projectKind).toBe('library');
    expect(coverage.hostObservations).toEqual(expect.arrayContaining([
      expect.objectContaining({ project: 'apps/api/Api.csproj', role: 'web-host', status: 'verified' }),
      expect.objectContaining({ project: 'apps/health/Health.csproj', role: 'health-endpoint-host', status: 'verified' }),
      expect.objectContaining({ project: 'apps/worker/Worker.csproj', role: 'worker-host', status: 'verified' })
    ]));
    const api = coverage.hostObservations.find((host) => host.project === 'apps/api/Api.csproj');
    expect(api?.responsibilities.map((item) => item.name)).toEqual(expect.arrayContaining([
      'persistence registration', 'service registration', 'route registration'
    ]));
    expect(coverage.primaryApplicationHost.status).toBe('not-established');
  });

  it('reports a startup candidate without promoting host construction alone to verified', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'app'), { recursive: true });
    await fs.writeFile(path.join(root, 'app', 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web" />');
    await fs.writeFile(path.join(root, 'app', 'Program.cs'), 'var builder = WebApplication.CreateBuilder(args);');
    const snapshot = emptyIndex();
    snapshot.files = Object.fromEntries(['app/App.csproj', 'app/Program.cs'].map((item) => [item, file(item)]));
    const coverage = (await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'startup' })))
      .data.architectureBrief as { codeObserved: { dotnetProjectCoverage: { verifiedEntryPoints: unknown[]; candidateEntryPoints: { evidenceRole: string }[] } } };
    expect(coverage.codeObserved.dotnetProjectCoverage.verifiedEntryPoints).toEqual([]);
    expect(coverage.codeObserved.dotnetProjectCoverage.candidateEntryPoints).toHaveLength(1);
    expect(coverage.codeObserved.dotnetProjectCoverage.candidateEntryPoints[0]?.evidenceRole).toBe('claim-support');
  });

  it('reads supported .slnx project paths and reports unsupported metadata separately', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'App.slnx'), '<Solution>\n  <Project Path="src/App.csproj" />\n</Solution>');
    await fs.writeFile(path.join(root, 'src', 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web" />');
    await fs.writeFile(path.join(root, 'global.json'), '{"sdk":{"version":"8.0.100"}}');
    const snapshot = emptyIndex();
    snapshot.files = Object.fromEntries(['App.slnx', 'src/App.csproj', 'global.json'].map((item) => [item, file(item)]));
    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'startup' }));
    const coverage = (response.data.architectureBrief as {
      codeObserved: { dotnetProjectCoverage: {
        discoveredProjectCount: number;
        analyzedProjectCount: number | null;
        solutions: { projectPaths: { path: string }[] }[];
        unsupportedMetadata: string[];
      } };
    }).codeObserved.dotnetProjectCoverage;
    expect(coverage.solutions[0]?.projectPaths).toEqual([expect.objectContaining({ path: 'src/App.csproj' })]);
    expect(coverage.unsupportedMetadata).toContain('global.json');
    expect(coverage.discoveredProjectCount).toBe(1);
    expect(coverage.analyzedProjectCount).toBeNull();
    expect(response.summary).toContain('analyzer completion unknown');
    expect(response.summary).toContain('startup status unknown');
  });

  it('keeps .NET project coverage unknown when only C# source is indexed', async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'Program.cs'), 'Console.WriteLine("candidate");');
    const snapshot = emptyIndex();
    snapshot.files = { 'src/Program.cs': file('src/Program.cs') };

    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'startup' }));
    const brief = response.data.architectureBrief as {
      codeObserved: { dotnetProjectCoverage: { status: string; discoveredProjectCount: number | null; indexedCSharpFileCount: number; analyzedProjectCount: number | null } };
      unknowns: string[];
    };
    expect(brief.codeObserved.dotnetProjectCoverage).toMatchObject({
      status: 'unknown',
      discoveredProjectCount: null,
      indexedCSharpFileCount: 1,
      analyzedProjectCount: null
    });
    expect(brief.unknowns.some((item) => item.includes('C# source files are indexed, but no .csproj'))).toBe(true);
    expect(response.nextBestActions[0]).toContain('Rebuild the local index');
  });

  it('keeps broad symbol spans as symbol locations rather than precise relationship evidence', async () => {
    const root = await fixture();
    const snapshot = emptyIndex();
    snapshot.symbols = { huge: { ...symbol('huge', 'src/huge.ts', 'HugeClass'), kind: 'class', location: { path: 'src/huge.ts', startLine: 3, startColumn: 0, endLine: 1_600, endColumn: 1 } } };
    const response = await buildProjectArchitectureResponse(snapshot, root, UnderstandProjectInputSchema.parse({ topic: 'architecture' }));
    const brief = response.data.architectureBrief as {
      codeObserved: { modulesWithExportedSymbols: { evidenceRole: string; claimConfidence: string; evidenceIndices: number[] }[] };
    };
    expect(brief.codeObserved.modulesWithExportedSymbols[0]).toMatchObject({ evidenceRole: 'symbol-location', claimConfidence: 'low' });
    const symbolLocation = response.evidence[brief.codeObserved.modulesWithExportedSymbols[0]!.evidenceIndices[0]!];
    expect(symbolLocation).toMatchObject({ path: 'src/huge.ts', startLine: 3, symbolId: 'huge' });
    expect(symbolLocation?.endLine).toBeUndefined();
  });
});
