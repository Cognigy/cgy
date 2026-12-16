import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { ConfigError, UsageError } from '../errors.js';
import { invalidPlaceholderNames, isPlaceholderOnly, placeholderNames, resolvePlaceholders } from './placeholders.js';

export const CONFIG_FILE = 'cognigy.yaml';

/** How `cgy release` works in an environment (SPEC.md §7). */
export interface ReleaseConfig {
  /** Endpoints (by name) customers use; all of the project's endpoints (but the candidates) when not set. */
  endpoints?: string[];
  /** Endpoints (by name) that get a new release first; `release --promote` then switches `endpoints`. */
  candidate?: string[];
  /** Release snapshots to keep (besides any an endpoint uses). */
  keep: number;
}

export const DEFAULT_KEEP = 3;

/** One environment as written in cognigy.yaml (placeholders unresolved). */
export interface EnvironmentConfig {
  name: string;
  baseUrl: string;
  projectRef: string;
  apiKey: string;
  protected: boolean;
  release: ReleaseConfig;
}

export interface ProjectConfig {
  version: 1;
  project: string;
  environments: Record<string, EnvironmentConfig>;
  /** env name -> resource file path -> fields to override */
  overrides: Record<string, Record<string, Record<string, unknown>>>;
  pull: PullConfig;
  knowledge: KnowledgeConfig;
  /** Absolute path of cognigy.yaml. */
  path: string;
  /** Directory that contains cognigy.yaml: the project root. */
  root: string;
}

export interface PullConfig {
  /** Commit the environment's changes as the Cognigy users who made them (default true). */
  authors: boolean;
}

export interface KnowledgeConfig {
  /** Knowledge stores managed in git as CTXT files, by name, or all of the project's (default none). */
  stores: string[] | 'all';
}

/** An environment ready to use: placeholders resolved. */
export interface ResolvedEnvironment {
  name: string;
  baseUrl: string;
  projectRef: string;
  apiKey: string;
  protected: boolean;
  release: ReleaseConfig;
}

export interface Issue {
  path: string;
  message: string;
}

const ENV_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const TOP_LEVEL = new Set(['version', 'project', 'environments', 'overrides', 'pull', 'knowledge']);
const ENV_KEYS = new Set(['baseUrl', 'projectRef', 'apiKey', 'protected', 'release']);

/** Finds cognigy.yaml: the explicit path, or the nearest one in `cwd` or above (like git). */
export function findConfig(cwd: string, explicit?: string): string {
  if (explicit) {
    const p = isAbsolute(explicit) ? explicit : resolve(cwd, explicit);
    if (!existsSync(p)) throw new ConfigError(`Config file not found: ${p}`, { code: 'config.not_found' });
    return p;
  }
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ConfigError(`No ${CONFIG_FILE} found in ${resolve(cwd)} or any parent directory.`, {
    code: 'config.not_found',
    hint: "Run 'cgy init' to create one, or pass --config <path>.",
  });
}

export function loadConfig(path: string): ProjectConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(`Cannot read ${path}: ${(error as Error).message}`, { code: 'config.unreadable', cause: error });
  }
  return parseConfig(text, path);
}

/** Parses and validates cognigy.yaml. All problems are reported together. */
export function parseConfig(text: string, path: string): ProjectConfig {
  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    const issues = doc.errors.map((e) => ({ path: e.linePos ? `line ${e.linePos[0].line}` : '(file)', message: e.message.split('\n')[0] ?? e.message }));
    throw invalid(path, issues);
  }
  const raw = doc.toJS() as unknown;
  const issues: Issue[] = [];
  const config = validate(raw, issues);
  if (issues.length > 0 || !config) throw invalid(path, issues);
  return { ...config, path, root: dirname(path) };
}

function invalid(path: string, issues: Issue[]): ConfigError {
  const list = issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n');
  return new ConfigError(`${path} is not valid:\n${list}`, { code: 'config.invalid', details: { file: path, issues } });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validate(raw: unknown, issues: Issue[]): Omit<ProjectConfig, 'path' | 'root'> | undefined {
  if (!isRecord(raw)) {
    issues.push({ path: '(root)', message: 'must be a mapping with version, project and environments' });
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL.has(key)) issues.push({ path: key, message: `unknown key (allowed: ${[...TOP_LEVEL].join(', ')})` });
  }
  if (raw.version !== 1) issues.push({ path: 'version', message: 'must be 1' });
  if (typeof raw.project !== 'string' || raw.project.trim() === '') issues.push({ path: 'project', message: 'must be a non-empty string' });

  const environments: Record<string, EnvironmentConfig> = {};
  if (!isRecord(raw.environments) || Object.keys(raw.environments).length === 0) {
    issues.push({ path: 'environments', message: 'must define at least one environment' });
  } else {
    for (const [name, value] of Object.entries(raw.environments)) {
      const env = validateEnvironment(name, value, issues);
      if (env) environments[name] = env;
    }
  }

  const overrides: ProjectConfig['overrides'] = {};
  if (raw.overrides !== undefined) {
    if (!isRecord(raw.overrides)) {
      issues.push({ path: 'overrides', message: 'must be a mapping of environment name to file overrides' });
    } else {
      for (const [envName, files] of Object.entries(raw.overrides)) {
        const at = `overrides.${envName}`;
        if (isRecord(raw.environments) && !(envName in raw.environments)) issues.push({ path: at, message: `unknown environment '${envName}'` });
        if (!isRecord(files)) {
          issues.push({ path: at, message: 'must map resource file paths to fields' });
          continue;
        }
        overrides[envName] = {};
        for (const [file, fields] of Object.entries(files)) {
          if (isAbsolute(file) || file.split(/[\\/]/).includes('..')) issues.push({ path: `${at}.${file}`, message: 'must be a path inside the project' });
          if (!isRecord(fields)) issues.push({ path: `${at}.${file}`, message: 'must be a mapping of fields' });
          else overrides[envName][file] = fields;
        }
      }
    }
  }

  for (const name of invalidPlaceholderNames(raw)) {
    issues.push({ path: '(placeholders)', message: `\${env:${name}} is not a valid environment variable name` });
  }

  const pull: PullConfig = { authors: true };
  if (raw.pull !== undefined) {
    if (!isRecord(raw.pull)) issues.push({ path: 'pull', message: 'must be a mapping (allowed: authors)' });
    else {
      for (const key of Object.keys(raw.pull)) if (key !== 'authors') issues.push({ path: `pull.${key}`, message: 'unknown key (allowed: authors)' });
      if (raw.pull.authors !== undefined) {
        if (typeof raw.pull.authors !== 'boolean') issues.push({ path: 'pull.authors', message: 'must be true or false' });
        else pull.authors = raw.pull.authors;
      }
    }
  }

  const knowledge: KnowledgeConfig = { stores: [] };
  if (raw.knowledge !== undefined) {
    if (!isRecord(raw.knowledge)) issues.push({ path: 'knowledge', message: 'must be a mapping (allowed: stores)' });
    else {
      for (const key of Object.keys(raw.knowledge)) if (key !== 'stores') issues.push({ path: `knowledge.${key}`, message: 'unknown key (allowed: stores)' });
      const stores = raw.knowledge.stores;
      if (stores === 'all') knowledge.stores = 'all';
      else if (Array.isArray(stores) && stores.every((n) => typeof n === 'string' && n.trim() !== '')) knowledge.stores = [...new Set(stores as string[])];
      else if (stores !== undefined) issues.push({ path: 'knowledge.stores', message: "must be a list of store names, or 'all'" });
    }
  }

  return { version: 1, project: String(raw.project ?? ''), environments, overrides, pull, knowledge };
}

function validateEnvironment(name: string, value: unknown, issues: Issue[]): EnvironmentConfig | undefined {
  const at = `environments.${name}`;
  if (!ENV_NAME.test(name)) issues.push({ path: at, message: 'name must be lowercase letters, digits and hyphens, starting with a letter' });
  if (!isRecord(value)) {
    issues.push({ path: at, message: 'must be a mapping with baseUrl, projectRef and apiKey' });
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!ENV_KEYS.has(key)) issues.push({ path: `${at}.${key}`, message: `unknown key (allowed: ${[...ENV_KEYS].join(', ')})` });
  }

  const { baseUrl, projectRef, apiKey } = value;
  if (typeof baseUrl !== 'string' || baseUrl === '') {
    issues.push({ path: `${at}.baseUrl`, message: 'is required' });
  } else if (placeholderNames(baseUrl).length === 0) {
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') issues.push({ path: `${at}.baseUrl`, message: 'must be an http(s) URL' });
    } catch {
      issues.push({ path: `${at}.baseUrl`, message: 'must be a URL, e.g. https://api-trial.cognigy.ai' });
    }
  }
  if (typeof projectRef !== 'string' || projectRef === '') issues.push({ path: `${at}.projectRef`, message: 'is required (project ID or name)' });
  if (typeof apiKey !== 'string' || apiKey === '') {
    issues.push({ path: `${at}.apiKey`, message: 'is required, as ${env:VARIABLE_NAME}' });
  } else if (!isPlaceholderOnly(apiKey)) {
    issues.push({ path: `${at}.apiKey`, message: 'must be a placeholder like ${env:CGY_API_KEY}; never put API keys in cognigy.yaml' });
  }
  if (value.protected !== undefined && typeof value.protected !== 'boolean') issues.push({ path: `${at}.protected`, message: 'must be true or false' });
  const release: ReleaseConfig = { keep: DEFAULT_KEEP };
  if (value.release !== undefined) {
    if (!isRecord(value.release)) issues.push({ path: `${at}.release`, message: 'must be a mapping with endpoints, candidate and/or keep' });
    else {
      for (const key of Object.keys(value.release)) if (!['endpoints', 'candidate', 'keep'].includes(key)) issues.push({ path: `${at}.release.${key}`, message: 'unknown key (allowed: endpoints, candidate, keep)' });
      const { endpoints, candidate, keep } = value.release;
      const names = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((e) => typeof e === 'string' && e !== '');
      if (endpoints !== undefined) {
        if (!names(endpoints)) issues.push({ path: `${at}.release.endpoints`, message: 'must be a list of endpoint names' });
        else release.endpoints = endpoints;
      }
      if (candidate !== undefined) {
        if (!names(candidate)) issues.push({ path: `${at}.release.candidate`, message: 'must be a list of endpoint names' });
        else {
          const both = candidate.filter((n) => release.endpoints?.includes(n));
          if (both.length > 0) issues.push({ path: `${at}.release.candidate`, message: `${both.join(', ')} cannot be both a candidate and a customer endpoint` });
          else release.candidate = candidate;
        }
      }
      if (keep !== undefined) {
        if (!Number.isInteger(keep) || (keep as number) < 2) issues.push({ path: `${at}.release.keep`, message: 'must be a whole number, at least 2 (the current release and one to roll back to)' });
        else release.keep = keep as number;
      }
    }
  }

  return {
    name,
    baseUrl: String(baseUrl ?? ''),
    projectRef: String(projectRef ?? ''),
    apiKey: String(apiKey ?? ''),
    protected: value.protected === true,
    release,
  };
}

/** Picks the environment: --env / CGY_ENV, or the only one defined. */
export function selectEnvironment(config: ProjectConfig, name: string | undefined): EnvironmentConfig {
  const names = Object.keys(config.environments);
  if (!name) {
    if (names.length === 1) return config.environments[names[0] as string] as EnvironmentConfig;
    throw new UsageError(`Choose an environment: ${names.join(', ')}`, { code: 'usage.env_required', hint: 'Pass --env <name> or set CGY_ENV.' });
  }
  const env = config.environments[name];
  if (!env) {
    throw new UsageError(`Unknown environment '${name}'. Defined in ${CONFIG_FILE}: ${names.join(', ')}`, { code: 'usage.unknown_env' });
  }
  return env;
}

/** Resolves an environment's placeholders from the process environment. */
export function resolveEnvironment(env: EnvironmentConfig, processEnv: NodeJS.ProcessEnv): ResolvedEnvironment {
  const resolved = resolvePlaceholders(
    { baseUrl: env.baseUrl, projectRef: env.projectRef, apiKey: env.apiKey },
    processEnv,
    `environment '${env.name}'`,
  );
  return { name: env.name, protected: env.protected, release: env.release, ...resolved, baseUrl: resolved.baseUrl.replace(/\/+$/, '') };
}

/** Variables an environment needs, from its own settings and its overrides. */
export function requiredVariables(config: ProjectConfig, envName: string): string[] {
  const env = config.environments[envName];
  return placeholderNames([env, config.overrides[envName] ?? {}]);
}
