import { ConfigError } from '../errors.js';

/** `${env:NAME}` — the only way to put secrets or environment-specific values into config (SPEC.md §5, R7). */
const PLACEHOLDER = /\$\{env:([^}]*)\}/g;
const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isPlaceholderOnly(value: string): boolean {
  return /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(value);
}

/** Every variable name referenced anywhere in `value` (deep), in order of first appearance. */
export function placeholderNames(value: unknown): string[] {
  const names = new Set<string>();
  walk(value, (s) => {
    for (const m of s.matchAll(PLACEHOLDER)) names.add(m[1] ?? '');
  });
  return [...names];
}

/** Names that are not valid environment variable names, e.g. `${env:my-key}`. */
export function invalidPlaceholderNames(value: unknown): string[] {
  return placeholderNames(value).filter((n) => !VALID_NAME.test(n));
}

/**
 * Replaces every `${env:NAME}` in `value` (deep). All missing variables are
 * reported at once.
 */
export function resolvePlaceholders<T>(value: T, env: NodeJS.ProcessEnv, context = 'configuration'): T {
  const missing = placeholderNames(value).filter((n) => env[n] === undefined || env[n] === '');
  if (missing.length > 0) {
    throw new ConfigError(`Missing environment variable${missing.length > 1 ? 's' : ''} for ${context}: ${missing.join(', ')}`, {
      code: 'config.missing_env',
      hint: 'Set them in your shell or CI secret store. They are never read from cognigy.yaml.',
      details: { missing },
    });
  }
  return map(value, (s) => s.replace(PLACEHOLDER, (_m, name: string) => env[name] ?? '')) as T;
}

function walk(value: unknown, visit: (s: string) => void): void {
  if (typeof value === 'string') visit(value);
  else if (Array.isArray(value)) value.forEach((v) => walk(v, visit));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => walk(v, visit));
}

function map(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => map(v, fn));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, map(v, fn)]));
  return value;
}
