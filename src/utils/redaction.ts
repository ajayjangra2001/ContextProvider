const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9]+)* PRIVATE KEY-----/gi,
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /((?:aws_(?:access_key_id|secret_access_key|session_token)|azure_(?:client_secret|storage_account_key)|client_secret|google_api_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
  /(mongodb(?:\+srv)?:\/\/[^\s:@/]+:)[^@/\s]+@/gi,
  /\b((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret|private[_-]?key|account[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)(?:\s*;\s*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret|account[_-]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+))*/gi,
  /("(?:private_key|client_secret|refresh_token|access_token|password)"\s*:\s*")[^"]*(")/gi
];

/** Redacts common credential shapes before snippets or metadata leave an analysis boundary. */
export function redactSecrets(value: string): string {
  return SECRET_PATTERNS.reduce((current, pattern) => current.replace(pattern, (...args: unknown[]) => {
    const match = String(args[0]);
    const captures = args.slice(1, -2).filter((capture): capture is string => typeof capture === 'string');
    if (captures.length >= 2) return `${captures[0]}[REDACTED]${captures[1]}`;
    if (captures.length === 1) return `${captures[0]}[REDACTED]`;
    return match ? '[REDACTED]' : '';
  }), value);
}

/** Bounded recursive sanitizer for structured results; drops prototype-sensitive object keys. */
export function redactSecretsInValue(value: unknown, depth = 0, budget = { remaining: 240 * 1024 }): unknown {
  if (typeof value === 'string') {
    const safe = redactSecrets(value.slice(0, 20_000));
    const bounded = Buffer.byteLength(safe, 'utf8') <= budget.remaining ? safe : safe.slice(0, Math.max(0, budget.remaining));
    budget.remaining = Math.max(0, budget.remaining - Buffer.byteLength(bounded, 'utf8'));
    return bounded;
  }
  if (Array.isArray(value)) return depth >= 12 ? [] : value.slice(0, 500).map((item) => redactSecretsInValue(item, depth + 1, budget));
  if (!value || typeof value !== 'object') return value;
  if (depth >= 12) return '[TRUNCATED]';
  const safe: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value).slice(0, 500)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    if (budget.remaining <= 0) break;
    safe[key.slice(0, 256)] = redactSecretsInValue(item, depth + 1, budget);
  }
  return safe;
}
