import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { isPathWithinRoot, normalizePath } from '../utils/paths';

interface PathMapping {
  readonly pattern: string;
  readonly targets: readonly string[];
}

/** Resolves local TypeScript imports, including tsconfig baseUrl and paths aliases. */
export class ImportResolver {
  private readonly resolutionCache = new Map<string, string | undefined>();
  private configPromise: Promise<{ readonly baseUrl: string; readonly paths: readonly PathMapping[] }> | undefined;
  private readonly filesByNamespace = new Map<string, Set<string>>();
  private readonly namespacesByFile = new Map<string, Set<string>>();

  public constructor(
    private readonly workspaceRoot: string,
    private readonly tsConfigPath = path.join(workspaceRoot, 'tsconfig.json')
  ) {}

  /** Resolves relative and configured alias imports to existing local files. */
  public async resolveImport(specifier: string, containingFile: string): Promise<string | undefined> {
    if (specifier.length > 1_024 || !isPathWithinRoot(containingFile, this.workspaceRoot)) return undefined;
    const cacheKey = `${path.resolve(containingFile)}\0${specifier}`;
    const cached = this.resolutionCache.get(cacheKey);
    if (cached) {
      try {
        if ((await fs.stat(cached)).isFile()) return cached;
      } catch {
        this.resolutionCache.delete(cacheKey);
      }
    }
    const config = await this.loadPathMappings();
    const candidates: string[] = [];
    if (specifier.startsWith('.')) {
      candidates.push(path.resolve(path.dirname(containingFile), specifier));
    } else {
      for (const mapping of config.paths) {
        const substitution = matchPathMapping(specifier, mapping.pattern);
        if (substitution === undefined) continue;
        for (const target of mapping.targets) candidates.push(path.resolve(config.baseUrl, target.replace('*', substitution)));
      }
      if (path.isAbsolute(specifier)) candidates.push(specifier);
    }

    for (const candidate of candidates) {
      if (!isPathWithinRoot(candidate, this.workspaceRoot)) continue;
      const resolved = await resolveFileCandidate(candidate);
      if (resolved && isPathWithinRoot(await fs.realpath(resolved), this.workspaceRoot)) {
        const normalized = normalizePath(resolved);
        this.rememberResolution(cacheKey, normalized);
        return normalized;
      }
    }
    return undefined;
  }

  /** Drops cached results after file or tsconfig changes. */
  public clearCache(): void {
    this.resolutionCache.clear();
    this.configPromise = undefined;
  }

  /** Adds a namespace declaration to the in-memory C# source map. */
  public registerNamespace(namespaceName: string, filePath: string): void {
    const normalizedFile = normalizePath(path.resolve(filePath));
    const namespaces = this.namespacesByFile.get(normalizedFile) ?? new Set<string>();
    namespaces.add(namespaceName);
    this.namespacesByFile.set(normalizedFile, namespaces);
    const files = this.filesByNamespace.get(namespaceName) ?? new Set<string>();
    files.add(normalizedFile);
    this.filesByNamespace.set(namespaceName, files);
  }

  /** Removes stale namespace registrations when a file is reanalyzed or deleted. */
  public removeFileNamespaces(filePath: string): void {
    const normalizedFile = normalizePath(path.resolve(filePath));
    for (const namespaceName of this.namespacesByFile.get(normalizedFile) ?? []) {
      const files = this.filesByNamespace.get(namespaceName);
      files?.delete(normalizedFile);
      if (files?.size === 0) this.filesByNamespace.delete(namespaceName);
    }
    this.namespacesByFile.delete(normalizedFile);
  }

  /** Returns previously analyzed files declaring the specified namespace. */
  public resolveNamespace(namespaceName: string): readonly string[] {
    return [...(this.filesByNamespace.get(namespaceName) ?? [])].sort();
  }

  private loadPathMappings(): Promise<{ readonly baseUrl: string; readonly paths: readonly PathMapping[] }> {
    this.configPromise ??= this.readPathMappings();
    return this.configPromise;
  }

  private rememberResolution(key: string, value: string): void {
    this.resolutionCache.delete(key);
    this.resolutionCache.set(key, value);
    if (this.resolutionCache.size > 4_096) {
      const oldest = this.resolutionCache.keys().next().value;
      if (oldest !== undefined) this.resolutionCache.delete(oldest);
    }
  }

  private async readPathMappings(): Promise<{ readonly baseUrl: string; readonly paths: readonly PathMapping[] }> {
    const fallback = { baseUrl: this.workspaceRoot, paths: [] as readonly PathMapping[] };
    let loaded: ts.ParsedCommandLine | undefined;
    try {
      const config = ts.readConfigFile(this.tsConfigPath, ts.sys.readFile);
      if (config.error) return fallback;
      const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(this.tsConfigPath), {}, this.tsConfigPath);
      loaded = parsed;
    } catch {
      return fallback;
    }
    const baseUrl = loaded.options.baseUrl ?? path.dirname(this.tsConfigPath);
    const paths = loaded.options.paths ?? {};
    return {
      baseUrl,
      paths: Object.entries(paths).map(([pattern, targets]) => ({ pattern, targets }))
    };
  }
}

function matchPathMapping(specifier: string, pattern: string): string | undefined {
  const wildcard = pattern.indexOf('*');
  if (wildcard < 0) return specifier === pattern ? '' : undefined;
  const prefix = pattern.slice(0, wildcard);
  const suffix = pattern.slice(wildcard + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) return undefined;
  return specifier.slice(prefix.length, specifier.length - suffix.length || undefined);
}

async function resolveFileCandidate(candidate: string): Promise<string | undefined> {
  const extension = path.extname(candidate).toLowerCase();
  const candidates = [candidate];
  if (extension === '.js' || extension === '.jsx' || extension === '.mjs' || extension === '.cjs') {
    candidates.push(candidate.slice(0, -extension.length) + '.ts', candidate.slice(0, -extension.length) + '.tsx', candidate.slice(0, -extension.length) + '.d.ts');
  } else if (!extension) {
    for (const sourceExtension of ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']) {
      candidates.push(`${candidate}${sourceExtension}`);
    }
  }
  for (const filePath of candidates) {
    try {
      if ((await fs.stat(filePath)).isFile()) return path.resolve(filePath);
    } catch {
      // Candidate probing is expected to encounter missing paths.
    }
  }
  try {
    if ((await fs.stat(candidate)).isDirectory()) {
      for (const indexName of ['index.ts', 'index.tsx', 'index.d.ts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs']) {
        const indexPath = path.join(candidate, indexName);
        try {
          if ((await fs.stat(indexPath)).isFile()) return path.resolve(indexPath);
        } catch {
          // Continue probing barrel-file candidates.
        }
      }
    }
  } catch {
    // Non-directory candidates are a normal miss.
  }
  return undefined;
}
