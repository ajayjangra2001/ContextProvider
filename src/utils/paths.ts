import * as path from 'node:path';

/** Normalizes separators and dot segments without resolving against the host OS. */
export function normalizePath(value: string): string {
  const slashPath = value.replace(/[\\]+/g, '/');
  const isUnc = slashPath.startsWith('//');
  const normalized = path.posix.normalize(slashPath);
  if (!isUnc) return normalized;
  return `/${normalized.replace(/^\/+/, '')}`;
}

/** Returns true when a normalized path is the root or a descendant of it. */
export function isPathWithinRoot(candidate: string, root: string): boolean {
  const absoluteCandidate = path.resolve(candidate);
  const absoluteRoot = path.resolve(root);
  const relative = path.relative(absoluteRoot, absoluteCandidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Converts an absolute path into a normalized workspace-relative path. */
export function toWorkspaceRelativePath(candidate: string, root: string): string | undefined {
  const absoluteCandidate = path.resolve(candidate);
  const absoluteRoot = path.resolve(root);
  const relative = path.relative(absoluteRoot, absoluteCandidate);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return normalizePath(relative);
}

/** Validates an untrusted workspace-relative path without consulting the filesystem. */
export function isSafeWorkspaceRelativePath(value: string): boolean {
  if (!value || value.length > 1_024 || value.includes('\0')) return false;
  const normalized = normalizePath(value);
  if (normalized === '.' || normalized.startsWith('../') || path.posix.isAbsolute(normalized) || path.win32.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) return false;
  return normalized.split('/').every((segment) => segment && segment !== '.' && segment !== '..' && !['__proto__', 'prototype', 'constructor'].includes(segment.toLowerCase()));
}

/** Matches an exact workspace path or a descendant path, without substring collisions. */
export function matchesWorkspacePath(candidate: string, filter: string): boolean {
  const normalizedCandidate = normalizePath(candidate);
  const normalizedFilter = normalizePath(filter).replace(/\/+$/, '');
  return Boolean(normalizedFilter) && (normalizedCandidate === normalizedFilter || normalizedCandidate.startsWith(`${normalizedFilter}/`));
}

/** Resolves a safe relative path under a workspace root, rejecting traversal and absolute paths. */
export function resolveWorkspacePath(root: string, relativePath: string): string | undefined {
  if (!isSafeWorkspaceRelativePath(relativePath)) return undefined;
  const absoluteRoot = path.resolve(root);
  const absoluteTarget = path.resolve(absoluteRoot, relativePath);
  const relative = path.relative(absoluteRoot, absoluteTarget);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return absoluteTarget;
}

/** Identifies paths that must never be indexed, regardless of user include globs. */
export function isSensitiveWorkspacePath(relativePath: string): boolean {
  if (!isSafeWorkspaceRelativePath(relativePath)) return true;
  const segments = normalizePath(relativePath).split('/').map((segment) => segment.toLowerCase());
  if (segments.slice(0, -1).some((segment) => ['secrets', 'secret', '.ssh', '.aws', '.azure', '.gcloud'].includes(segment))) return true;
  const name = segments.at(-1) ?? '';
  return name === '.env' || name.startsWith('.env.') || ['.npmrc', '.pypirc', '.netrc', '.dockercfg', 'credentials', 'secrets'].includes(name)
    || /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|identity)(?:$|\.)/.test(name)
    || /\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(name)
    || /^(?:service-account|serviceaccount)[-_].*\.json$/.test(name)
    || /\.tfstate(?:\.backup)?$/.test(name);
}
