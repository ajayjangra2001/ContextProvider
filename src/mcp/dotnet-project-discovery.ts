import * as path from 'node:path';
import type { EvidenceReference, FileRecord, SymbolRecord } from '../types';
import { normalizePath } from '../utils/paths';
import { readBoundedWorkspaceText } from './local-file-evidence';

const MAX_PROJECT_FILES = 64;
const MAX_SOLUTIONS = 16;
const MAX_SOURCE_FILES = 4;
const MAX_METADATA_BYTES = 128 * 1024;
const MAX_SOURCE_BYTES = 256 * 1024;

export interface DotnetProjectReference {
  readonly path: string;
  readonly evidence: EvidenceReference;
}

export interface DotnetProject {
  readonly path: string;
  readonly root: string;
  readonly sdk?: string;
  readonly projectKind: 'test' | 'web-capable' | 'worker-capable' | 'executable' | 'library' | 'unknown';
  readonly executable: boolean;
  readonly executableIndicator: 'verified' | 'not executable' | 'unknown';
  readonly solutionMembership: 'listed' | 'not-listed' | 'unknown';
  readonly hasIndexedCSharpSource: boolean;
  readonly indexedSymbolCount: number;
  readonly evidence: EvidenceReference;
  readonly references: readonly DotnetProjectReference[];
}

export interface DotnetEntryPoint {
  readonly project: string;
  readonly path: string;
  readonly kind: string;
  readonly evidence: EvidenceReference;
  readonly evidenceRole: 'claim-support' | 'symbol-location';
}

export interface DotnetSolutionProject {
  readonly path: string;
  readonly evidence: EvidenceReference;
}

export interface DotnetHostObservation {
  readonly project: string;
  readonly path: string;
  readonly status: 'verified' | 'candidate';
  readonly role: 'web-host' | 'health-endpoint-host' | 'worker-host' | 'executable-host' | 'unknown';
  readonly responsibilities: readonly { readonly name: string; readonly evidence: EvidenceReference }[];
}

export interface DotnetDiscovery {
  readonly status: 'available' | 'partial' | 'unknown';
  readonly projects: readonly DotnetProject[];
  readonly solutions: readonly { readonly path: string; readonly projectPaths: readonly DotnetSolutionProject[]; readonly evidence: EvidenceReference }[];
  readonly verifiedEntryPoints: readonly DotnetEntryPoint[];
  readonly candidateEntryPoints: readonly DotnetEntryPoint[];
  readonly hostObservations: readonly DotnetHostObservation[];
  readonly unsupportedMetadata: readonly string[];
  readonly unknowns: readonly string[];
  readonly discoveredCount: number;
  readonly indexedCSharpFileCount: number;
  readonly symbolEvidenceProjectCount: number;
  readonly truncated: boolean;
}

export async function discoverDotnetProjects(
  files: Record<string, FileRecord>,
  symbols: Record<string, SymbolRecord>,
  workspaceRoot: string,
  signal?: AbortSignal
): Promise<DotnetDiscovery> {
  const filePaths = Object.keys(files).map(normalizePath);
  const projectPaths = filePaths.filter((filePath) => /\.csproj$/i.test(filePath)).sort();
  const solutionPaths = filePaths.filter((filePath) => /\.(?:sln|slnx)$/i.test(filePath)).sort();
  const allUnsupportedMetadata = filePaths.filter((filePath) =>
    /(?:^|\/)(?:[^/]+\.slnf|Directory\.Build\.(?:props|targets)|Directory\.Packages\.props|global\.json)$/i.test(filePath)
  );
  const unsupportedMetadata = allUnsupportedMetadata.slice(0, 12);
  let truncated = projectPaths.length > MAX_PROJECT_FILES || solutionPaths.length > MAX_SOLUTIONS || allUnsupportedMetadata.length > unsupportedMetadata.length;
  const projects: DotnetProject[] = [];
  const unknowns: string[] = [];
  const sourceSymbols = Object.values(symbols);
  const csharpFiles = Object.values(files).filter((file) => /\.cs$/i.test(file.path));
  const mainSymbolPaths = new Set(sourceSymbols.filter((symbol) => symbol.name === 'Main').map((symbol) => normalizePath(symbol.filePath)));

  for (const projectPath of projectPaths.slice(0, MAX_PROJECT_FILES)) {
    throwIfAborted(signal);
    const text = await readBoundedWorkspaceText(workspaceRoot, projectPath, MAX_METADATA_BYTES, signal);
    if (text === undefined) {
      unknowns.push(`Project metadata could not be read or exceeded the local inspection limit: ${projectPath}.`);
      continue;
    }
    const xml = maskXmlComments(text);
    const root = path.posix.dirname(projectPath) === '.' ? '' : path.posix.dirname(projectPath);
    const sdkMatch = /<Project\b[^>]*\bSdk\s*=\s*["']([^"']+)["']/i.exec(xml)
      ?? /<Sdk\b[^>]*\bName\s*=\s*["']([^"']+)["']/i.exec(xml);
    const outputType = findXmlValue(xml, 'OutputType');
    const sdk = sdkMatch?.[1];
    const sdkKind = sdk && /Microsoft\.NET\.Sdk\.Web/i.test(sdk) ? 'web-capable'
      : sdk && /Microsoft\.NET\.Sdk\.Worker/i.test(sdk) ? 'worker-capable' : undefined;
    const normalizedOutputType = outputType?.value.toLowerCase();
    const isTestProject = /<IsTestProject\b[^>]*>\s*true\s*</i.test(xml)
      || /<PackageReference\b[^>]*\bInclude\s*=\s*["']Microsoft\.NET\.Test\.Sdk["']/i.test(xml);
    const executable = normalizedOutputType === 'exe'
      || (normalizedOutputType === undefined && Boolean(sdkKind));
    const executableIndicator = executable ? 'verified'
      : normalizedOutputType === 'library' ? 'not executable' : 'unknown';
    const projectKind = isTestProject ? 'test'
      : sdkKind ?? (normalizedOutputType === 'exe' ? 'executable'
        : normalizedOutputType === 'library' ? 'library' : 'unknown');
    const projectReferences = [...xml.matchAll(/<ProjectReference\b[^>]*\bInclude\s*=\s*["']([^"']+)["'][^>]*\/?>/gi)];
    if (projectReferences.length > 64) {
      truncated = true;
      unknowns.push(`ProjectReference inspection was bounded for ${projectPath}.`);
    }
    const references = projectReferences.slice(0, 64)
      .flatMap((match) => {
        const referencePath = resolveMetadataReference(root, match[1] ?? '');
        if (!referencePath) return [];
        return [{ path: referencePath, evidence: makeEvidence(projectPath, lineAt(xml, match.index ?? 0), 'dependency') }];
      });
    const projectEvidenceLine = sdkMatch ? lineAt(xml, sdkMatch.index)
      : outputType?.line ?? lineAt(xml, Math.max(0, xml.indexOf('<Project')));
    projects.push({
      path: projectPath,
      root,
      ...(sdk ? { sdk } : {}),
      projectKind,
      executable,
      executableIndicator,
      solutionMembership: 'unknown',
      hasIndexedCSharpSource: false,
      indexedSymbolCount: 0,
      evidence: makeEvidence(projectPath, outputType?.value.toLowerCase() === 'exe' ? outputType.line : projectEvidenceLine, 'source'),
      references
    });
  }

  const projectRoots = projects.map((project) => project.root);
  for (let index = 0; index < projects.length; index += 1) {
    const project = projects[index];
    if (!project) continue;
    const projectFiles = csharpFiles.filter((file) => belongsToProject(file.path, project.root, projectRoots));
    const projectFilePaths = new Set(projectFiles.map((file) => normalizePath(file.path)));
    const indexedSymbolCount = sourceSymbols.filter((symbol) => projectFilePaths.has(normalizePath(symbol.filePath))).length;
    projects[index] = {
      ...project,
      hasIndexedCSharpSource: projectFiles.length > 0,
      indexedSymbolCount
    };
  }

  const solutions: { path: string; projectPaths: DotnetSolutionProject[]; evidence: EvidenceReference }[] = [];
  for (const solutionPath of solutionPaths.slice(0, MAX_SOLUTIONS)) {
    throwIfAborted(signal);
    const text = await readBoundedWorkspaceText(workspaceRoot, solutionPath, MAX_METADATA_BYTES, signal);
    if (text === undefined) {
      unknowns.push(`Solution metadata could not be read or exceeded the local inspection limit: ${solutionPath}.`);
      continue;
    }
    const xml = /\.slnx$/i.test(solutionPath) ? maskXmlComments(text) : text;
    const root = path.posix.dirname(solutionPath) === '.' ? '' : path.posix.dirname(solutionPath);
    const references = /\.slnx$/i.test(solutionPath)
      ? [...xml.matchAll(/<Project\b[^>]*\bPath\s*=\s*["']([^"']+\.csproj)["'][^>]*\/?>/gi)]
      : [...xml.matchAll(/Project\("[^"]+"\)\s*=\s*"[^"]+"\s*,\s*"([^"]+\.csproj)"/gi)];
    if (references.length > 128) {
      truncated = true;
      unknowns.push(`Solution project inspection was bounded for ${solutionPath}.`);
    }
    const projectPaths = references.slice(0, 128).flatMap((match) => {
      const target = resolveMetadataReference(root, match[1] ?? '');
      return target ? [{ path: target, evidence: makeEvidence(solutionPath, lineAt(xml, match.index ?? 0), 'source') }] : [];
    });
    solutions.push({ path: solutionPath, projectPaths, evidence: makeEvidence(solutionPath, 1, 'source') });
  }

  const solutionProjectPaths = new Set(solutions.flatMap((solution) => solution.projectPaths.map((project) => project.path)));
  const solutionMetadataAvailable = solutions.length > 0;
  for (let index = 0; index < projects.length; index += 1) {
    const project = projects[index];
    if (!project) continue;
    projects[index] = {
      ...project,
      solutionMembership: !solutionMetadataAvailable ? 'unknown'
        : solutionProjectPaths.has(project.path) ? 'listed' : 'not-listed'
    };
  }

  const indexedProjectPaths = new Set(projectPaths);
  for (const project of projects) {
    for (const reference of project.references) {
      if (!indexedProjectPaths.has(reference.path)) unknowns.push(`ProjectReference target metadata is not present in the persisted index: ${reference.path}.`);
    }
  }
  for (const solution of solutions) {
    for (const reference of solution.projectPaths) {
      if (!indexedProjectPaths.has(reference.path)) unknowns.push(`Solution project metadata is not present in the persisted index: ${reference.path}.`);
    }
  }

  const verifiedEntryPoints: DotnetEntryPoint[] = [];
  const candidateEntryPoints: DotnetEntryPoint[] = [];
  const hostObservations: DotnetHostObservation[] = [];
  for (const project of projects) {
    const allSourceFiles = csharpFiles
      .filter((file) => belongsToProject(file.path, project.root, projectRoots))
      .filter((file) => /(?:^|\/)(?:Program|Startup)\.cs$/i.test(file.path)
        || mainSymbolPaths.has(normalizePath(file.path)))
      .sort((left, right) => startupPriority(left.path, mainSymbolPaths) - startupPriority(right.path, mainSymbolPaths)
        || left.path.localeCompare(right.path));
    if (allSourceFiles.length > MAX_SOURCE_FILES) {
      truncated = true;
      unknowns.push(`Startup source inspection was bounded for ${project.path}.`);
    }
    const sourceFiles = allSourceFiles.slice(0, MAX_SOURCE_FILES);
    let recognizedStartup = false;
    for (const file of sourceFiles) {
      throwIfAborted(signal);
      const text = await readBoundedWorkspaceText(workspaceRoot, file.path, MAX_SOURCE_BYTES, signal);
      if (text === undefined) {
        unknowns.push(`Potential startup source could not be inspected within the local size limit: ${file.path}.`);
        continue;
      }
      const code = maskCSharpCommentsAndStrings(text);
      const main = findLine(code, /\bstatic\s+(?:async\s+)?(?:Task(?:\s*<\s*int\s*>)?|int|void)\s+Main\s*\(/i);
      const hostConstruction = findLine(code, /\b(?:WebApplication\.Create(?:Slim)?Builder|Host\.Create(?:Default|Application)?Builder|CreateHostBuilder|ConfigureWebHostDefaults|new\s+HostApplicationBuilder|new\s+WebHostBuilder)\b/i);
      const hostBuild = findLine(code, /\.Build\s*\(/i);
      const hostRun = findLine(code, /\.(?:Run|RunAsync)\s*\(/i);
      const startupRegistration = findLine(code, /\bUseStartup\s*</i);
      const startupDeclaration = findLine(code, /\b(?:class|record)\s+Startup\b/i);
      const responsibilities = [
        ...(hostConstruction ? [{ name: 'host construction', match: hostConstruction }] : []),
        ...(hostBuild ? [{ name: 'host build', match: hostBuild }] : []),
        ...(hostRun ? [{ name: 'host run', match: hostRun }] : []),
        ...(startupRegistration ? [{ name: 'startup registration', match: startupRegistration }] : []),
        ...collectResponsibilityMatches(code, text)
      ];
      const verified = project.executable && (Boolean(main) || Boolean(hostConstruction && hostBuild && hostRun));
      const entryPointEvidence = verified
        ? main ?? hostRun ?? hostConstruction
        : main ?? hostConstruction ?? startupRegistration ?? startupDeclaration;
      const hasStartupEvidence = Boolean(entryPointEvidence);
      if (verified && entryPointEvidence) {
        verifiedEntryPoints.push({
          project: project.path,
          path: file.path,
          kind: main ? 'static Main method in executable project' : 'host construction, build, and run sequence',
          evidence: makeEvidence(file.path, entryPointEvidence.line, 'source'),
          evidenceRole: 'claim-support'
        });
        recognizedStartup = true;
      } else {
        candidateEntryPoints.push({
          project: project.path,
          path: file.path,
          kind: hasStartupEvidence ? 'startup-related declaration; entry point or host startup not verified' : 'conventional startup file; contents not recognized as an entry point',
          evidence: entryPointEvidence ? makeEvidence(file.path, entryPointEvidence.line, 'source') : makeEvidence(file.path, undefined, 'source'),
          evidenceRole: entryPointEvidence ? 'claim-support' : 'symbol-location'
        });
      }
      if (hasStartupEvidence || responsibilities.length > 0) {
        const healthOnly = project.projectKind === 'web-capable' && hasOnlyHealthRoutes(code, text);
        hostObservations.push({
          project: project.path,
          path: file.path,
          status: verified ? 'verified' : 'candidate',
          role: healthOnly ? 'health-endpoint-host'
            : project.projectKind === 'web-capable' ? 'web-host'
            : project.projectKind === 'worker-capable' ? 'worker-host'
              : project.executable ? 'executable-host' : 'unknown',
          responsibilities: responsibilities.slice(0, 8).map(({ name, match }) => ({
            name,
            evidence: makeEvidence(file.path, match.line, 'source')
          }))
        });
      }
    }
    if (project.executable && !recognizedStartup) {
      unknowns.push(`Startup is unverified for ${project.path}: no static Main declaration or recognized host construction/build/run sequence was established in bounded startup sources.`);
    }
    if (!project.hasIndexedCSharpSource) unknowns.push(`Indexed C# source presence is unknown for ${project.path}: no C# source file is present in the persisted index under this project.`);
  }

  if (truncated) unknowns.push('Project or solution discovery was bounded; project coverage is incomplete.');
  if (projectPaths.length === 0 && solutionPaths.length === 0) {
    unknowns.push(csharpFiles.length
      ? 'C# source files are indexed, but no .csproj, .sln, or .slnx metadata is present in the persisted index; excluded, unindexed, and unsupported metadata cannot be distinguished.'
      : 'No .csproj, .sln, or .slnx metadata was found in the persisted index. Excluded or unindexed metadata cannot be distinguished from an unsupported project layout.');
  }
  const status = projectPaths.length + solutionPaths.length === 0 ? 'unknown' : truncated || unknowns.length > 0 ? 'partial' : 'available';
  unknowns.push('Repository-wide project coverage is unknown because the persisted index does not retain scanner exclusions or initial-scan truncation state.');
  const discoveredPaths = new Set([...projectPaths, ...solutions.flatMap((solution) => solution.projectPaths.map((reference) => reference.path))]);
  return {
    status,
    projects,
    solutions,
    verifiedEntryPoints,
    candidateEntryPoints,
    hostObservations,
    unsupportedMetadata,
    unknowns: [...new Set(unknowns)].slice(0, 16),
    discoveredCount: discoveredPaths.size,
    indexedCSharpFileCount: csharpFiles.length,
    symbolEvidenceProjectCount: projects.filter((project) => project.indexedSymbolCount > 0).length,
    truncated
  };
}

function startupPriority(filePath: string, mainSymbolPaths: ReadonlySet<string>): number {
  if (mainSymbolPaths.has(normalizePath(filePath))) return 0;
  return /(?:^|\/)Program\.cs$/i.test(filePath) ? 1
    : /(?:^|\/)Startup\.cs$/i.test(filePath) ? 2 : 3;
}

function collectResponsibilityMatches(code: string, source: string): { readonly name: string; readonly match: { readonly line: number } }[] {
  const patterns: readonly [string, RegExp][] = [
    ['route registration', /\.(?:MapGet|MapPost|MapPut|MapPatch|MapDelete|MapControllers|MapRazorComponents)\s*\(/i],
    ['service registration', /\.(?:AddScoped|AddSingleton|AddTransient|AddHostedService|AddApplicationPart)(?:\s*<|\s*\()/i],
    ['persistence registration', /\.AddDbContext(?:Pool)?(?:\s*<|\s*\()/i]
  ];
  const found = patterns.flatMap(([name, pattern]) => {
    const match = findLine(code, pattern);
    return match ? [{ name, match }] : [];
  });
  const healthRoute = findHealthRoute(code, source);
  return healthRoute ? [...found, { name: 'health endpoint registration', match: healthRoute }] : found;
}

function hasOnlyHealthRoutes(code: string, source: string): boolean {
  const routes = [...code.matchAll(/\.(?:MapGet|MapPost|MapPut|MapPatch|MapDelete)\s*\(/gi)];
  if (!routes.length || code.match(/\.Map(?:Controllers|RazorComponents)\s*\(/i)) return false;
  return routes.every((route) => {
    const offset = route.index ?? 0;
    return isHealthPath(source.slice(offset, offset + 300));
  });
}

function findHealthRoute(code: string, source: string): { line: number } | undefined {
  const routes = [...code.matchAll(/\.(?:MapGet|MapPost|MapPut|MapPatch|MapDelete)\s*\(/gi)];
  for (const route of routes) {
    const offset = route.index ?? 0;
    if (isHealthPath(source.slice(offset, offset + 300))) return { line: lineAt(code, offset) };
  }
  return undefined;
}

function isHealthPath(source: string): boolean {
  return /^\s*\(\s*["']\/(?:health|healthz|ready|live)(?:\/|["'])/i.test(source)
    || /^\s*["']\/(?:health|healthz|ready|live)(?:\/|["'])/i.test(source.slice(source.indexOf('(') + 1));
}

function belongsToProject(filePath: string, root: string, allRoots: readonly string[]): boolean {
  const normalized = normalizePath(filePath);
  if (root && !normalized.startsWith(`${root}/`)) return false;
  return !allRoots.some((other) => other !== root && other.length > root.length
    && (!root || other.startsWith(`${root}/`)) && normalized.startsWith(`${other}/`));
}

function resolveMetadataReference(root: string, reference: string): string | undefined {
  const normalized = normalizePath(path.posix.join(root, normalizePath(reference)));
  return normalized && normalized !== '.' && normalized !== '..' && !normalized.startsWith('../') && !path.posix.isAbsolute(normalized)
    ? normalized : undefined;
}

function findXmlValue(text: string, element: string): { value: string; line: number } | undefined {
  const match = new RegExp(`<${element}\\b[^>]*>\\s*([^<]+)\\s*</${element}\\s*>`, 'i').exec(text);
  const value = match?.[1]?.trim();
  return value && match ? { value, line: lineAt(text, match.index) } : undefined;
}

function findLine(text: string, pattern: RegExp): { line: number } | undefined {
  const match = pattern.exec(text);
  return match ? { line: lineAt(text, match.index) } : undefined;
}

function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split(/\r?\n/).length;
}

function maskXmlComments(source: string): string {
  return source.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\r\n]/g, ' '));
}

function maskCSharpCommentsAndStrings(source: string): string {
  const characters = source.split('');
  const mask = (start: number, end: number): void => {
    for (let index = start; index < end; index += 1) {
      if (characters[index] !== '\n' && characters[index] !== '\r') characters[index] = ' ';
    }
  };
  const quotedEnd = (quoteIndex: number, quote: string, verbatim: boolean, rawQuotes: number): number => {
    let index = quoteIndex + rawQuotes;
    while (index < source.length) {
      if (rawQuotes > 1) {
        let run = 0;
        while (source[index + run] === quote) run += 1;
        if (run >= rawQuotes) return index + rawQuotes;
        index += Math.max(1, run);
      } else if (verbatim && source[index] === quote && source[index + 1] === quote) index += 2;
      else if (!verbatim && source[index] === '\\') index += 2;
      else if (source[index] === quote) return index + 1;
      else index += 1;
    }
    return source.length;
  };

  for (let index = 0; index < source.length;) {
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index + 2);
      const stop = end < 0 ? source.length : end;
      mask(index, stop);
      index = stop;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      mask(index, stop);
      index = stop;
      continue;
    }
    let quoteIndex = index;
    let verbatim = false;
    if (source[index] === '@' && source[index + 1] === '"') {
      quoteIndex = index + 1;
      verbatim = true;
    } else if (source[index] === '@' && source[index + 1] === '$' && source[index + 2] === '"') {
      quoteIndex = index + 2;
      verbatim = true;
    } else if (source[index] === '"' || source[index] === '\'') {
      quoteIndex = index;
    } else {
      index += 1;
      continue;
    }
    const quote = source[quoteIndex]!;
    let run = 1;
    while (source[quoteIndex + run] === quote) run += 1;
    const rawQuotes = quote === '"' && run >= 3 ? run : 1;
    const end = quotedEnd(quoteIndex, quote, verbatim, rawQuotes);
    mask(index, end);
    index = end;
  }
  return characters.join('');
}

function makeEvidence(pathValue: string, startLine: number | undefined, evidenceType: EvidenceReference['evidenceType']): EvidenceReference {
  return { path: normalizePath(pathValue), ...(startLine === undefined ? {} : { startLine }), evidenceType };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled.');
}
