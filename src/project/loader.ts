import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parse } from 'yaml';
import { ConfigError } from '../errors.js';
import { KIND_KEY, MANAGED_ROOTS } from './files.js';
import { SINGLETON_TYPES, type NormalizedDoc } from './normalize.js';
import { listFiles } from './writer.js';
import type { Issue } from './config.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Kinds `cgy pull` writes; anything else in a resource folder is an error. */
export const KNOWN_KINDS = new Set([
  'aiAgentV2',
  'aiAgentV2Persona',
  'aiAgentV2Skill',
  'aiAgentV2Tool',
  'aiAgentV2McpServer',
  'largeLanguageModel',
  'connection',
  'flow',
  'chart',
  'flowSettings',
  'flowState',
  'intentTrainGroup',
  'nodeData',
  'locale',
  'vgProjectSpeechSettings',
  'projectSettings',
  'endpoint',
  'knowledgeStore',
]);

export interface LoadedDoc extends NormalizedDoc {
  /** The YAML file the document came from, project-relative. */
  path: string;
}

/** Text of every file in the resource folders, project-relative paths. */
export function readProjectFiles(root: string): Map<string, string> {
  return new Map(listFiles(root, MANAGED_ROOTS).map((p) => [p, readFileSync(join(root, p), 'utf8')]));
}

/**
 * Reads the project's resource files back into documents (the inverse of
 * renderFiles). `$file` references are inlined. All problems are reported
 * together.
 */
export function loadProjectDocs(root: string): NormalizedDoc[] {
  return docsFromFiles(readProjectFiles(root)).map(({ path: _path, ...doc }) => doc);
}

/** Like loadProjectDocs, from file contents in memory (e.g. after applying overrides). */
export function docsFromFiles(files: Map<string, string>): LoadedDoc[] {
  const issues: Issue[] = [];
  const docs: LoadedDoc[] = [];
  const seenAt = new Map<string, string>();
  for (const [path, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.endsWith('.yaml')) continue;
    let data: unknown;
    try {
      data = parse(text);
    } catch (error) {
      issues.push({ path, message: `invalid YAML: ${(error as Error).message.split('\n')[0]}` });
      continue;
    }
    if (!isObj(data) || typeof data[KIND_KEY] !== 'string') {
      issues.push({ path, message: `missing \`${KIND_KEY}:\`` });
      continue;
    }
    const { [KIND_KEY]: kindValue, ...doc } = data;
    const kind = kindValue as string;
    if (!KNOWN_KINDS.has(kind)) {
      issues.push({ path, message: `unknown kind '${kind}'` });
      continue;
    }
    const inlined = inlineFiles(doc, files, posix.dirname(path), issues, path) as Obj;
    const key = keyOf(kind, inlined);
    if (!key) {
      issues.push({ path, message: 'cannot tell which resource this is (missing referenceId, name or flowReference)' });
      continue;
    }
    const first = seenAt.get(key);
    if (first) {
      issues.push({ path, message: `same resource as ${first} (${key})` });
      continue;
    }
    seenAt.set(key, path);
    docs.push({ key, type: kind, doc: inlined, path });
  }

  if (issues.length > 0) {
    throw new ConfigError(`The resource files have problems:\n${issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n')}`, {
      code: 'files.invalid',
      details: { issues },
    });
  }
  return docs.sort((a, b) => a.key.localeCompare(b.key));
}

/** The stable key of a document, as normalize.ts assigns it. */
export function keyOf(kind: string, doc: Obj): string | undefined {
  if (kind === 'locale') return typeof doc.name === 'string' ? `locale:${doc.name}` : undefined;
  // Endpoints have no referenceId: they are matched by name.
  if (kind === 'endpoint') return typeof doc.name === 'string' && doc.name ? `endpoint:${doc.name}` : undefined;
  // Each environment's store has its own referenceId (spike K13): matched by name.
  if (kind === 'knowledgeStore') return typeof doc.name === 'string' && doc.name ? `knowledgeStore#${doc.name}` : undefined;
  if (SINGLETON_TYPES.has(kind) || kind === 'projectSettings') return `${kind}@project`;
  if (typeof doc.referenceId === 'string' && doc.referenceId) return `${kind}:${doc.referenceId}`;
  const owner = doc.resourceReference ?? doc.flowReference;
  return typeof owner === 'string' && owner ? `${kind}@${owner}` : undefined;
}

function inlineFiles(value: unknown, files: Map<string, string>, dir: string, issues: Issue[], from: string): unknown {
  if (Array.isArray(value)) return value.map((v) => inlineFiles(v, files, dir, issues, from));
  if (isObj(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$file' && typeof value.$file === 'string') {
      const rel = posix.normalize(posix.join(dir, value.$file));
      if (rel.startsWith('..')) {
        issues.push({ path: from, message: `$file '${value.$file}' points outside the project` });
        return '';
      }
      const text = files.get(rel);
      if (text === undefined) {
        issues.push({ path: from, message: `$file '${value.$file}' not found (${rel})` });
        return '';
      }
      return text;
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inlineFiles(v, files, dir, issues, from)]));
  }
  return value;
}
