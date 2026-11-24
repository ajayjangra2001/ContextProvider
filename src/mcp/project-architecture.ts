import * as path from 'node:path';
import type { CallEdge, DependencyEdge, EvidenceReference, FileRecord, SymbolRecord } from '../types';
import type { IndexSnapshot } from '../indexing/index-serializer';
import { normalizePath } from '../utils/paths';
import { readBoundedWorkspaceText, workspaceFileExists } from './local-file-evidence';
import { discoverDotnetProjects } from './dotnet-project-discovery';
import type { McpResponseEnvelope, UnderstandProjectInput } from './tool-schemas';

const MAX_MANIFESTS = 24;
const MAX_DOCUMENTS = 5;
const MAX_EVIDENCE = 32;

interface ManifestInfo {
  readonly path: string;
  readonly root: string;
  readonly entries: readonly { readonly value: string; readonly line: number; readonly kind: string }[];
}

export async function buildProjectArchitectureResponse(
  snapshot: IndexSnapshot,
  workspaceRoot: string,
  input: UnderstandProjectInput,
  signal?: AbortSignal
): Promise<McpResponseEnvelope> {
  throwIfAborted(signal);
  const relevantFiles = collectRelevantFiles(snapshot.files, signal);
  const manifests = await readManifests(relevantFiles.manifests, workspaceRoot, signal);
  const dotnet = await discoverDotnetProjects(snapshot.files, snapshot.symbols, workspaceRoot, signal);
  const declaredEntries: { project: string; path: string; kind: string; manifestEvidence: EvidenceReference; targetEvidence?: EvidenceReference; sourceFile?: string }[] = [];
  for (const manifest of manifests) {
    for (const entry of manifest.entries) {
      const target = normalizePath(path.posix.join(manifest.root, entry.value));
      const indexedSource = sourceForEntry(manifest.root, entry.value, snapshot.files);
      const targetExists = await workspaceFileExists(workspaceRoot, target, signal);
      if (!targetExists && !indexedSource) continue;
      declaredEntries.push({
        project: manifest.root || '.',
        path: target,
        kind: entry.kind,
        manifestEvidence: makeEvidence(manifest.path, entry.line, 'source'),
        ...((indexedSource ?? (targetExists ? target : undefined)) ? { targetEvidence: makeEvidence(indexedSource ?? target, undefined, 'source') } : {}),
        ...(indexedSource ? { sourceFile: indexedSource } : {})
      });
    }
  }
  const entryLimit = input.depth === 'detailed' ? 16 : 8;
  const boundedEntries = declaredEntries.slice(0, entryLimit);
  const docs = input.includeArchitecture ? await readArchitectureDocumentation(relevantFiles.documents, workspaceRoot, signal) : [];
  const dependencyResult = input.includeArchitecture ? collectDependencyBoundaries(snapshot.dependencyEdges, input.depth === 'detailed' ? 10 : 6, signal) : { items: [], totalCount: 0 };
  const moduleResult = input.includeArchitecture ? collectModules(snapshot.symbols, input.depth === 'detailed' ? 8 : 5, signal) : { items: [], totalCount: 0 };
  const dependencyBoundaries = dependencyResult.items;
  const modules = moduleResult.items;
  const plausibleHostProjects = new Set([
    ...declaredEntries.map((entry) => entry.project),
    ...dotnet.verifiedEntryPoints.map((entry) => entry.project),
    ...dotnet.candidateEntryPoints.map((entry) => entry.project),
    ...dotnet.hostObservations.map((entry) => entry.project)
  ]);
  const packageManifestProjectCount = new Set(manifests.map((manifest) => manifest.root || '.')).size;
  const callFlows = input.includeDataFlow ? collectEntryFlows(snapshot, boundedEntries, input.depth === 'detailed' ? 8 : 4, signal) : [];
  const manifestsWithoutEntries = manifests.filter((manifest) => !declaredEntries.some((entry) => entry.manifestEvidence.path === manifest.path)).length;
  const evidence = uniqueEvidence([
    ...dotnet.verifiedEntryPoints.map((entry) => entry.evidence),
    ...dotnet.hostObservations.flatMap((host) => host.responsibilities.map((item) => item.evidence)),
    ...dotnet.projects.filter((project) => project.solutionMembership === 'listed')
      .flatMap((project) => project.references.map((reference) => reference.evidence)),
    ...dotnet.solutions.flatMap((solution) => solution.projectPaths.map((project) => project.evidence)),
    ...boundedEntries.flatMap((item) => [item.manifestEvidence, ...(item.targetEvidence ? [item.targetEvidence] : [])]),
    ...dotnet.projects.map((project) => project.evidence),
    ...dotnet.solutions.map((solution) => solution.evidence),
    ...dotnet.candidateEntryPoints.map((entry) => entry.evidence),
    ...docs.map((item) => item.evidence),
    ...manifests.slice(0, input.depth === 'detailed' ? 16 : 8).map((manifest) => makeEvidence(manifest.path, 1, 'source')),
    ...modules.flatMap((item) => item.evidence),
    ...dependencyBoundaries.flatMap((item) => item.evidence),
    ...callFlows.map((item) => item.evidence)
  ]).slice(0, MAX_EVIDENCE);
  const evidenceIndexes = new Map(evidence.map((item, index) => [evidenceKey(item), index]));
  const evidenceIndex = (item: EvidenceReference): number | undefined => evidenceIndexes.get(evidenceKey(item));
  const documentationConflicts = findDocumentationConflicts(docs, [
    ...boundedEntries.map((entry) => ({
      path: entry.path,
      sourceFile: entry.sourceFile,
      evidence: [entry.manifestEvidence, ...(entry.targetEvidence ? [entry.targetEvidence] : [])]
    })),
    ...dotnet.verifiedEntryPoints.map((entry) => ({ path: entry.path, evidence: [entry.evidence] }))
  ], evidenceIndex);
  const unknowns: string[] = [];
  if (input.includeArchitecture && !docs.length) unknowns.push('No bounded architecture section was found in the indexed documentation files.');
  if (!declaredEntries.length && dotnet.projects.length === 0) unknowns.push('No supported package or .NET project metadata was available to verify an entry point; project coverage is unknown.');
  if (input.includeArchitecture && !modules.length) unknowns.push('No exported symbols were available for technical file-path grouping.');
  if (input.includeArchitecture && !dependencyBoundaries.length) unknowns.push('No cross-path dependency group was available in the indexed graph.');
  if (input.includeDataFlow && !callFlows.length) unknowns.push('Request or startup flow is unknown because no resolved call path from a declared entry point was found.');
  if (input.includeDataFlow && !callFlows.length && dotnet.verifiedEntryPoints.length) {
    unknowns.push('C# startup flow beyond recognized host construction is unknown because top-level statements are not indexed as call-graph symbols.');
  }
  if (manifestsWithoutEntries > 0) unknowns.push('Some project manifests have no verified entry point; no single application host is assumed.');
  if (relevantFiles.manifestCount > manifests.length) unknowns.push('Additional project manifests were not inspected because the architecture scan is bounded; host coverage is incomplete.');
  if (documentationConflicts.length) unknowns.push('At least one explicit documented entry-point path differs from observed code declarations; inspect both cited evidence records.');
  if (hasUnresolvedCall(snapshot.callEdges, signal)) unknowns.push('Some call relationships remain unresolved in the indexed graph.');
  unknowns.push(...dotnet.unknowns);
  const brief = {
    documentationDescribed: docs.flatMap((item) => {
      const index = evidenceIndex(item.evidence);
      return index === undefined ? [] : [{ claim: item.claim, evidenceIndex: index }];
    }),
    codeObserved: {
      projectManifests: manifests.slice(0, input.depth === 'detailed' ? 16 : 8).flatMap((manifest) => {
        const index = evidenceIndex(makeEvidence(manifest.path, 1, 'source'));
        return index === undefined ? [] : [{ path: manifest.path, evidenceIndex: index }];
      }),
      dotnetProjectCoverage: {
        status: dotnet.status,
        projectCoverage: dotnet.status === 'unknown' ? 'unknown: no indexed .NET project or solution metadata'
          : dotnet.truncated ? 'partial: discovery was bounded'
            : 'observed indexed metadata; repository-wide completeness remains unknown',
        discoveredProjects: dotnet.projects.slice(0, input.depth === 'detailed' ? 16 : 8).flatMap((project) => {
          const index = evidenceIndex(project.evidence);
          if (index === undefined) return [];
          return [{
            path: project.path,
            sdk: project.sdk ?? 'unknown',
            projectKind: project.projectKind,
            executableIndicator: project.executableIndicator,
            solutionMembership: project.solutionMembership,
            indexedCSharpSource: project.hasIndexedCSharpSource ? 'present' : 'unknown',
            indexedSymbolCount: project.indexedSymbolCount,
            evidenceIndex: index,
            references: project.references.slice(0, 4).flatMap((reference) => {
              const referenceEvidenceIndex = evidenceIndex(reference.evidence);
              return referenceEvidenceIndex === undefined ? [] : [{ path: reference.path, evidenceIndex: referenceEvidenceIndex }];
            })
          }];
        }),
        solutions: dotnet.solutions.slice(0, 8).flatMap((solution) => {
          const index = evidenceIndex(solution.evidence);
          return index === undefined ? [] : [{
            path: solution.path,
            projectPaths: solution.projectPaths.slice(0, 16).map((project) => ({
              path: project.path,
              evidenceIndex: evidenceIndex(project.evidence)
            })),
            evidenceIndex: index
          }];
        }),
        verifiedEntryPoints: dotnet.verifiedEntryPoints.slice(0, input.depth === 'detailed' ? 16 : 8).flatMap((entry) => {
          const index = evidenceIndex(entry.evidence);
          return index === undefined ? [] : [{
            project: entry.project,
            path: entry.path,
            kind: entry.kind,
            evidenceRole: entry.evidenceRole,
            claimConfidence: 'verified',
            evidenceIndex: index
          }];
        }),
        candidateEntryPoints: dotnet.candidateEntryPoints.slice(0, input.depth === 'detailed' ? 16 : 8).flatMap((entry) => {
          const index = evidenceIndex(entry.evidence);
          return index === undefined ? [] : [{ project: entry.project, path: entry.path, kind: entry.kind, evidenceRole: entry.evidenceRole, evidenceIndex: index }];
        }),
        hostObservations: dotnet.hostObservations.slice(0, input.depth === 'detailed' ? 12 : 6).flatMap((host) => {
          const responsibilities = host.responsibilities.flatMap((item) => {
            const index = evidenceIndex(item.evidence);
            return index === undefined ? [] : [{ name: item.name, evidenceIndex: index }];
          });
          return [{
            project: host.project,
            path: host.path,
            status: host.status,
            role: host.role,
            claimConfidence: host.status === 'verified' ? 'verified' : 'candidate',
            responsibilities
          }];
        }),
        primaryApplicationHost: {
          status: 'not-established',
          explanation: 'Primary-host selection is not assessed; no host is selected from the available project and startup evidence.'
        },
        unsupportedMetadata: dotnet.unsupportedMetadata,
        repositoryCoverage: 'unknown: persisted index does not record excluded paths or initial scan truncation.',
        entryPointCoverage: dotnet.verifiedEntryPoints.length + dotnet.candidateEntryPoints.length
          ? 'Bounded observed entry points; not a repository-wide completeness claim.'
          : 'Unknown; no startup evidence was inspected.',
        observedVerifiedEntryPointCount: dotnet.verifiedEntryPoints.length + dotnet.candidateEntryPoints.length
          ? dotnet.verifiedEntryPoints.length : null,
        observedCandidateEntryPointCount: dotnet.verifiedEntryPoints.length + dotnet.candidateEntryPoints.length
          ? dotnet.candidateEntryPoints.length : null,
        discoveredProjectCount: dotnet.status === 'unknown' ? null : dotnet.discoveredCount,
        analyzedProjectCount: null,
        analysisCoverage: 'unknown: the persisted index does not record per-file analyzer completion.',
        indexedCSharpFileCount: dotnet.indexedCSharpFileCount,
        projectsWithSymbolEvidence: dotnet.symbolEvidenceProjectCount,
        coverageTruncated: dotnet.truncated
      },
      declaredEntryPoints: boundedEntries.flatMap((entry) => {
        const evidenceIndices = [entry.manifestEvidence, ...(entry.targetEvidence ? [entry.targetEvidence] : [])]
          .map(evidenceIndex).filter((index): index is number => index !== undefined);
        return evidenceIndices.length ? [{ project: entry.project, path: entry.path, kind: entry.kind, evidenceIndices }] : [];
      }),
      modulesWithExportedSymbols: modules.map((item) => ({
        path: item.path,
        exportedSymbols: item.exportedSymbols,
        groupingMeaning: 'Technical file-path group; not a domain module.',
        evidenceRole: 'symbol-location',
        claimConfidence: 'low',
        evidenceIndices: item.evidence.map(evidenceIndex).filter((index): index is number => index !== undefined)
      })).filter((item) => item.evidenceIndices.length > 0),
      dependencyBoundaries: dependencyBoundaries.map((item) => ({
        fromModule: item.fromModule,
        toModule: item.toModule,
        edgeCount: item.edgeCount,
        groupingMeaning: 'Cross-path graph group; not a verified layer or service boundary.',
        evidenceRole: 'graph-derived-file-location',
        claimConfidence: 'low',
        evidenceIndices: item.evidence.map(evidenceIndex).filter((index): index is number => index !== undefined)
      })).filter((item) => item.evidenceIndices.length > 0),
      observedCallFlows: callFlows.flatMap((item) => {
        const index = evidenceIndex(item.evidence);
        return index === undefined ? [] : [{ from: item.from, to: item.to, path: item.path, line: item.line, evidenceIndex: index }];
      }),
      documentationConflicts
    },
    inferred: ['Exported-symbol and dependency groups are derived from file-path prefixes, not verified domain modules or service boundaries.'],
    unknowns,
    claimClassification: {
      codeObserved: 'Claims are supported by indexed declarations or inspected local project/source metadata.',
      documentationDescribed: 'Documentation states intent and does not establish runtime enforcement.',
      inferred: 'File-path groupings are labeled low confidence and are not promoted to verified implementation claims.',
      unverified: 'Unknowns below identify relationships that were not established.'
    },
    multiplePlausibleHosts: plausibleHostProjects.size > 1,
    plausibleHostProjectCount: plausibleHostProjects.size,
    diagnostics: {
      technicalSymbolFileGroupCount: moduleResult.totalCount,
      technicalSymbolFileGroupMeaning: 'Exported-symbol groups derived from file paths; not domain modules.',
      crossPathDependencyGroupCount: dependencyResult.totalCount,
      crossPathDependencyGroupMeaning: 'Cross-path graph groups; not verified architectural layers or service boundaries.'
    }
  };
  const truncated = relevantFiles.manifestCount > MAX_MANIFESTS
    || relevantFiles.documentCount > MAX_DOCUMENTS
    || manifests.length > (input.depth === 'detailed' ? 16 : 8)
    || docs.length >= 8
    || moduleResult.totalCount > modules.length
    || dependencyResult.totalCount > dependencyBoundaries.length
    || uniqueEvidence([
      ...docs.map((item) => item.evidence),
      ...declaredEntries.flatMap((item) => [item.manifestEvidence, ...(item.targetEvidence ? [item.targetEvidence] : [])]),
      ...dotnet.projects.flatMap((project) => [project.evidence, ...project.references.map((reference) => reference.evidence)]),
      ...dotnet.solutions.flatMap((solution) => [solution.evidence, ...solution.projectPaths.map((project) => project.evidence)]),
      ...dotnet.verifiedEntryPoints.map((entry) => entry.evidence),
      ...dotnet.candidateEntryPoints.map((entry) => entry.evidence),
      ...modules.flatMap((item) => item.evidence),
      ...dependencyBoundaries.flatMap((item) => item.evidence),
      ...callFlows.map((item) => item.evidence)
    ]).length > MAX_EVIDENCE
    || declaredEntries.length > boundedEntries.length
    || dotnet.truncated
    || dotnet.projects.length > (input.depth === 'detailed' ? 16 : 8)
    || dotnet.verifiedEntryPoints.length > (input.depth === 'detailed' ? 16 : 8)
    || dotnet.candidateEntryPoints.length > (input.depth === 'detailed' ? 16 : 8);
  const dotnetSummary = dotnet.status === 'unknown'
    ? '.NET project discovery unknown; no indexed project or solution metadata was available'
    : `.NET ${dotnet.discoveredCount} project path(s) discovered from indexed metadata; ${dotnet.projects.length} project file metadata record(s) indexed; analyzer completion unknown; ${dotnet.verifiedEntryPoints.length + dotnet.candidateEntryPoints.length
      ? `${dotnet.verifiedEntryPoints.length} verified and ${dotnet.candidateEntryPoints.length} candidate startup point(s) observed`
      : 'startup status unknown'}`;
  const hostSummary = dotnet.hostObservations.length
    ? `Observed host roles: ${[...new Set(dotnet.hostObservations.map((host) => host.role))].join(', ')}; primary application host not established`
    : 'Host responsibilities and primary application host are unknown';
  const packageSummary = manifests.length
    ? `${declaredEntries.length} package-manifest entry point(s) observed in ${packageManifestProjectCount} indexed package manifest project(s)`
    : 'package-manifest entry-point coverage unknown';
  return {
    summary: `${packageSummary}; ${dotnetSummary}. ${hostSummary}. Documentation intent is kept separate from observed implementation.`,
    evidence,
    constraints: [
      'Documentation describes intended design; it is not proof of current runtime behavior.',
      'Only indexed declarations and inspected local manifest/source/documentation evidence are reported; documentation remains descriptive and unobserved relationships remain unknown.'
    ],
    nextBestActions: [
      ...(dotnet.status === 'unknown' && dotnet.indexedCSharpFileCount > 0
        ? ['Rebuild the local index after checking whether .NET project metadata is intentionally excluded; retry architecture discovery afterward.'] : []),
      ...(dotnet.hostObservations.length > 1
        ? ['Compare explicit launch/deployment configuration to establish whether one host is primary; no primary host is inferred from project count.'] : []),
      ...(unknowns.length ? ['Use search_code with a specific entry point or subsystem to verify an unresolved relationship.'] : []),
      ...(boundedEntries.length > 0 ? [`Inspect ${boundedEntries[0]!.path} and its cited call path.`] : ['Provide an entry point or architecture document to narrow the investigation.'])
    ].slice(0, 3),
    data: {
      topic: input.topic,
      depth: input.depth,
      architectureBrief: brief,
      truncated,
      followUpOptions: ['search_code for a named module or symbol', 'get_symbol_graph for a selected entry point']
    }
  };
}

function findDocumentationConflicts(
  docs: readonly { readonly claim: string; readonly evidence: EvidenceReference }[],
  entries: readonly { readonly path: string; readonly sourceFile?: string; readonly evidence: readonly EvidenceReference[] }[],
  evidenceIndex: (item: EvidenceReference) => number | undefined
): { documentedPaths: string[]; documentationEvidenceIndex: number; observedEntryPointIndices: number[] }[] {
  const conflicts: { documentedPaths: string[]; documentationEvidenceIndex: number; observedEntryPointIndices: number[] }[] = [];
  for (const doc of docs) {
    if (!/\b(?:entry\s+point|main\s+file|starts?\s+(?:at|in)|bootstraps?\s+from)\b/i.test(doc.claim)) continue;
    const documentedPaths = [...doc.claim.matchAll(/`([^`]+)`|((?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?[jt]sx?|cs|py|go|rs))/gi)]
      .map((match) => normalizePath(match[1] ?? match[2] ?? '').replace(/^\.\//, ''))
      .filter((value) => /\.(?:[cm]?[jt]sx?|cs|py|go|rs)$/i.test(value));
    if (!documentedPaths.length) continue;
    const entryPaths = entries.flatMap((entry) => [entry.path, ...(entry.sourceFile ? [entry.sourceFile] : [])])
      .map((entryPath) => normalizePath(entryPath).replace(/^\.\//, ''));
    if (documentedPaths.some((documentedPath) => entryPaths.includes(documentedPath))) continue;
    const documentationEvidenceIndex = evidenceIndex(doc.evidence);
    const observedEntryPointIndices = entries.flatMap((entry) => entry.evidence)
      .map(evidenceIndex).filter((index): index is number => index !== undefined);
    if (documentationEvidenceIndex === undefined || !observedEntryPointIndices.length) continue;
    conflicts.push({ documentedPaths, documentationEvidenceIndex, observedEntryPointIndices });
  }
  return conflicts.slice(0, 4);
}

function collectRelevantFiles(table: Record<string, FileRecord>, signal?: AbortSignal): { manifests: FileRecord[]; documents: FileRecord[]; manifestCount: number; documentCount: number } {
  const manifests: FileRecord[] = [];
  const documents: FileRecord[] = [];
  let manifestCount = 0;
  let documentCount = 0;
  let scanned = 0;
  for (const file of values(table)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    if (isManifest(file.path)) {
      manifestCount += 1;
      if (manifests.length < MAX_MANIFESTS) manifests.push(file);
    } else if (isArchitectureDocument(file.path)) {
      documentCount += 1;
      if (documents.length < MAX_DOCUMENTS) documents.push(file);
    }
  }
  return { manifests, documents, manifestCount, documentCount };
}

async function readManifests(candidates: readonly FileRecord[], workspaceRoot: string, signal?: AbortSignal): Promise<ManifestInfo[]> {
  const results: ManifestInfo[] = [];
  for (const file of candidates) {
    throwIfAborted(signal);
    const text = await readBoundedWorkspaceText(workspaceRoot, file.path, 64 * 1024, signal);
    if (!text) continue;
    let value: unknown;
    try { value = JSON.parse(text) as unknown; } catch { continue; }
    if (!isRecord(value)) continue;
    const root = path.posix.dirname(normalizePath(file.path));
    const entries: { value: string; line: number; kind: string }[] = [];
    addEntry(value.main, 'main', text, entries);
    if (isRecord(value.bin)) {
      for (const name of Object.keys(value.bin).slice(0, 4)) addEntry(value.bin[name], `bin.${name}`, text, entries);
    } else addEntry(value.bin, 'bin', text, entries);
    results.push({ path: file.path, root: root === '.' ? '' : root, entries });
  }
  return results;
}

function addEntry(value: unknown, kind: string, text: string, entries: { value: string; line: number; kind: string }[]): void {
  if (typeof value !== 'string' || value.length > 256) return;
  const normalized = normalizePath(value);
  if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return;
  const line = Math.max(1, text.slice(0, text.indexOf(JSON.stringify(value))).split(/\r?\n/).length);
  entries.push({ value: normalized, line, kind });
}

async function readArchitectureDocumentation(candidates: readonly FileRecord[], workspaceRoot: string, signal?: AbortSignal): Promise<{ claim: string; evidence: EvidenceReference }[]> {
  const claims: { claim: string; evidence: EvidenceReference }[] = [];
  for (const file of candidates) {
    throwIfAborted(signal);
    const text = await readBoundedWorkspaceText(workspaceRoot, file.path, 128 * 1024, signal);
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length && claims.length < 12; index += 1) {
      const heading = lines[index] ?? '';
      if (!/^#{1,4}\s/.test(heading) || !/(architecture|overview|flow|data|module|structure|persist|integrat|entry point)/i.test(heading)) continue;
      const sectionLines: string[] = [heading.trim()];
      for (let cursor = index + 1; cursor < lines.length && sectionLines.length < 4; cursor += 1) {
        if (/^#{1,4}\s/.test(lines[cursor] ?? '')) break;
        const line = (lines[cursor] ?? '').trim();
        if (line) sectionLines.push(line);
      }
      const claim = sectionLines.join(' ').slice(0, 480);
      if (claim.length > heading.trim().length) claims.push({ claim, evidence: makeEvidence(file.path, index + 1, 'documentation', Math.min(lines.length, index + sectionLines.length)) });
    }
  }
  return claims.slice(0, 8);
}

function collectModules(symbolTable: Record<string, SymbolRecord>, limit: number, signal?: AbortSignal): { items: { path: string; exportedSymbols: string[]; evidence: EvidenceReference[] }[]; totalCount: number } {
  const grouped = new Map<string, SymbolRecord[]>();
  let scanned = 0;
  for (const symbol of values(symbolTable)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    if (!symbol.exported) continue;
    const modulePath = moduleOf(symbol.filePath);
    if (!modulePath) continue;
    const group = grouped.get(modulePath) ?? [];
    if (group.length < 8) group.push(symbol);
    grouped.set(modulePath, group);
  }
  const all = [...grouped.entries()]
    .sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]))
  return {
    totalCount: all.length,
    items: all.slice(0, limit).map(([modulePath, symbols]) => ({
      path: modulePath,
      exportedSymbols: symbols.slice(0, 4).map((symbol) => `${symbol.name}: ${symbol.kind}`),
      evidence: symbols.slice(0, 2).map((symbol) => makeEvidence(symbol.filePath, symbol.location.startLine, 'source', undefined, symbol.id))
    }))
  };
}

function collectDependencyBoundaries(edgeTable: Record<string, DependencyEdge>, limit: number, signal?: AbortSignal): { items: { fromModule: string; toModule: string; edgeCount: number; evidence: EvidenceReference[] }[]; totalCount: number } {
  const groups = new Map<string, { fromModule: string; toModule: string; edgeCount: number; paths: Set<string> }>();
  let scanned = 0;
  for (const edge of values(edgeTable)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    const fromModule = moduleOf(edge.fromPath);
    const toModule = moduleOf(edge.toPath);
    if (!fromModule || !toModule || fromModule === toModule) continue;
    const key = `${fromModule}\0${toModule}`;
    const group = groups.get(key) ?? { fromModule, toModule, edgeCount: 0, paths: new Set<string>() };
    group.edgeCount += 1;
    group.paths.add(edge.fromPath);
    group.paths.add(edge.toPath);
    groups.set(key, group);
  }
  const all = [...groups.values()].sort((left, right) => right.edgeCount - left.edgeCount || left.fromModule.localeCompare(right.fromModule) || left.toModule.localeCompare(right.toModule));
  return {
    totalCount: all.length,
    items: all.slice(0, limit).map((group) => ({
      fromModule: group.fromModule,
      toModule: group.toModule,
      edgeCount: group.edgeCount,
      evidence: [...group.paths].slice(0, 2).map((filePath) => makeEvidence(filePath, undefined, 'dependency'))
    }))
  };
}

function collectEntryFlows(
  snapshot: IndexSnapshot,
  entries: readonly { readonly sourceFile?: string }[],
  depthLimit: number,
  signal?: AbortSignal
): { from: string; to: string; path: string; line: number; evidence: EvidenceReference }[] {
  const symbolById = snapshot.symbols;
  const entryFiles = new Set(entries.flatMap((entry) => entry.sourceFile ? [normalizePath(entry.sourceFile)] : []));
  const roots: SymbolRecord[] = [];
  for (const symbol of values(snapshot.symbols)) {
    if (entryFiles.has(normalizePath(symbol.filePath)) && symbol.exported && /^(activate|main|createApp|createServer|startServer|handler)$/i.test(symbol.name)) roots.push(symbol);
  }
  const outgoing = new Map<string, CallEdge[]>();
  let scanned = 0;
  for (const edge of values(snapshot.callEdges)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    if (edge.calleeSymbolId) {
      const current = outgoing.get(edge.callerSymbolId) ?? [];
      if (current.length < 16) current.push(edge);
      outgoing.set(edge.callerSymbolId, current);
    }
  }
  const flows: { from: string; to: string; path: string; line: number; evidence: EvidenceReference }[] = [];
  const visited = new Set(roots.map((symbol) => symbol.id));
  const queue = roots.map((symbol) => ({ id: symbol.id, depth: 0 }));
  for (let cursor = 0; cursor < queue.length && flows.length < (depthLimit >= 8 ? 8 : 4); cursor += 1) {
    throwIfAborted(signal);
    const current = queue[cursor]!;
    if (current.depth >= depthLimit) continue;
    for (const edge of outgoing.get(current.id) ?? []) {
      const calleeId = edge.calleeSymbolId;
      const caller = symbolById[current.id];
      const callee = calleeId ? symbolById[calleeId] : undefined;
      if (!caller || !callee || !calleeId) continue;
      flows.push({
        from: `${caller.name} (${caller.filePath})`,
        to: `${callee.name} (${callee.filePath})`,
        path: edge.location.path,
        line: edge.location.startLine,
        evidence: makeEvidence(edge.location.path, edge.location.startLine, 'dependency', edge.location.endLine, edge.callerSymbolId)
      });
      if (!visited.has(calleeId)) {
        visited.add(calleeId);
        queue.push({ id: calleeId, depth: current.depth + 1 });
      }
      if (flows.length >= (depthLimit >= 8 ? 8 : 4)) break;
    }
  }
  return flows;
}

function sourceForEntry(manifestRoot: string, entry: string, files: Record<string, FileRecord>): string | undefined {
  const relative = normalizePath(path.posix.join(manifestRoot, entry)).replace(/^(\.\/)+/, '');
  const sourceRelative = relative.replace(/^dist\//, 'src/').replace(/\.(?:mjs|cjs|js|jsx)$/i, '.ts');
  const candidates = [relative, sourceRelative, sourceRelative.replace(/\.ts$/i, '.tsx')];
  return candidates.find((candidate) => files[normalizePath(candidate)] !== undefined);
}

function moduleOf(value: string): string | undefined {
  const parts = normalizePath(value).split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/');
}

function isManifest(value: string): boolean {
  return /(?:^|\/)package\.json$/i.test(normalizePath(value));
}

function isArchitectureDocument(value: string): boolean {
  const normalized = normalizePath(value).toLowerCase();
  return /\.md$/.test(normalized) && (/(^|\/)readme\.md$/.test(normalized) || /(architecture|design|overview)/.test(path.posix.basename(normalized)));
}

function makeEvidence(pathValue: string, startLine: number | undefined, evidenceType: EvidenceReference['evidenceType'], endLine?: number, symbolId?: string): EvidenceReference {
  return {
    path: normalizePath(pathValue),
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
    ...(symbolId ? { symbolId } : {}),
    evidenceType
  };
}

function uniqueEvidence(items: readonly EvidenceReference[]): EvidenceReference[] {
  return [...new Map(items.map((item) => [`${item.path}\0${item.startLine ?? ''}\0${item.endLine ?? ''}\0${item.symbolId ?? ''}\0${item.evidenceType}`, item])).values()];
}
function hasUnresolvedCall(edgeTable: Record<string, CallEdge>, signal?: AbortSignal): boolean {
  let scanned = 0;
  for (const edge of values(edgeTable)) {
    if ((scanned++ & 255) === 0) throwIfAborted(signal);
    if (!edge.isResolved) return true;
  }
  return false;
}
function evidenceKey(item: EvidenceReference): string {
  return `${item.path}\0${item.startLine ?? ''}\0${item.endLine ?? ''}\0${item.symbolId ?? ''}\0${item.evidenceType}`;
}

function* values<T>(table: Record<string, T>): Iterable<T> {
  for (const key in table) if (Object.hasOwn(table, key)) {
    const value = table[key];
    if (value !== undefined) yield value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled.');
}
