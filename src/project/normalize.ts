import type { PackageFiles } from '../api/packages.js';

/**
 * Turns a package (files keyed by package-local ids, which change on every
 * export) into documents keyed by stable keys, without volatile or
 * server-computed fields. See ADR 0001 P2–P7, F1.
 *
 * Stable keys:
 *   <type>:<referenceId>        resources with a referenceId
 *   locale:<name>               locales (every project has its own locale ids)
 *   localeRef:<name>            a locale's referenceId, as agents use it
 *   knowledgeStore:<name>       a knowledge store's referenceId (stores are not in packages; see knowledge.ts)
 *   <type>@project              per-project singletons (speech settings)
 *   chart@<flowKey>             a flow's chart
 *   flowSettings@<flowKey>      a flow's settings
 *   rel@<nodeKey>               a chart relation (only inside charts)
 */

/** Fields that change on every export or differ between environments. */
export const VOLATILE_FIELDS = new Set([
  'createdAt',
  'createdBy',
  'lastChanged',
  'lastChangedAt',
  'lastChangedBy',
  'organisationId',
  'organisationReference',
  'projectId',
  'projectReference',
  'URLToken',
  'lastRelevantChangeAt',
  'lastRelevantChangeBy',
  'lastTrainedAt',
  'lastTrainedBy',
  'assignedToProjects',
]);

/** Computed by the platform; never written to files (ADR 0001 P14). */
export const COMPUTED_FIELDS = new Set(['transpiled', 'hasError', 'preview', 'transpiledTransformer']);

/** Types that exist once per project and are identified by type alone. */
export const SINGLETON_TYPES = new Set(['vgProjectSpeechSettings']);

export interface NormalizedDoc {
  key: string;
  type: string;
  doc: Record<string, unknown>;
}

type Json = unknown;
type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function typeOf(fileName: string): string {
  return fileName.includes('/') ? (fileName.split('/')[0] as string) : fileName;
}

/** Maps every package-local _id to its stable key. */
export function buildKeyMap(pkg: PackageFiles): Map<string, string> {
  const keys = new Map<string, string>();
  // 1. resources identified by themselves
  for (const [file, raw] of Object.entries(pkg)) {
    if (file === 'index.json' || !isObj(raw) || typeof raw._id !== 'string') continue;
    const type = typeOf(file);
    if (type === 'locale' && typeof raw.name === 'string') {
      keys.set(raw._id, `locale:${raw.name}`);
      // Agents refer to locales by referenceId; it differs per project too.
      if (typeof raw.referenceId === 'string') keys.set(raw.referenceId, `localeRef:${raw.name}`);
    } else if (SINGLETON_TYPES.has(type)) keys.set(raw._id, `${type}@project`);
    else if (typeof raw.referenceId === 'string' && raw.referenceId) keys.set(raw._id, `${type}:${raw.referenceId}`);
  }
  // 2. resources identified by their owner
  for (const [file, raw] of Object.entries(pkg)) {
    if (file === 'index.json' || !isObj(raw) || typeof raw._id !== 'string' || keys.has(raw._id)) continue;
    const type = typeOf(file);
    const owner = keys.get(String(raw.resourceReference ?? raw.flowReference ?? ''));
    if (owner) keys.set(raw._id, `${type}@${owner}`);
    if (type === 'chart' && Array.isArray(raw.relations)) {
      for (const rel of raw.relations) {
        if (isObj(rel) && typeof rel._id === 'string') {
          keys.set(rel._id, `rel@${keys.get(String(rel.node)) ?? String(rel.node)}`);
        }
      }
    }
  }
  return keys;
}

function normalizeValue(value: Json, keys: Map<string, string>, singletonIds: Set<string>): Json {
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, keys, singletonIds));
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      if (VOLATILE_FIELDS.has(k) || COMPUTED_FIELDS.has(k)) continue;
      out[k] = normalizeValue(v, keys, singletonIds);
    }
    return out;
  }
  if (typeof value === 'string') {
    const key = keys.get(value);
    if (key) return key;
    // A singleton's own database id appears inside it (e.g. vgSourceId); it is environment-specific.
    for (const id of singletonIds) if (value.includes(id)) return value.split(id).join('@project');
  }
  return value;
}

/**
 * Package -> stable documents, sorted by key. `extraKeys` maps ids of things
 * outside the package (e.g. knowledge store referenceIds) to stable keys.
 */
export function normalizePackage(pkg: PackageFiles, extraKeys?: Map<string, string>): NormalizedDoc[] {
  const keys = buildKeyMap(pkg);
  for (const [id, key] of extraKeys ?? []) if (!keys.has(id)) keys.set(id, key);
  const singletonIds = new Set<string>();
  for (const [file, raw] of Object.entries(pkg)) {
    if (isObj(raw) && SINGLETON_TYPES.has(typeOf(file)) && typeof raw._id === 'string') singletonIds.add(raw._id);
  }

  const docs: NormalizedDoc[] = [];
  for (const [file, raw] of Object.entries(pkg)) {
    if (file === 'index.json' || !isObj(raw)) continue;
    const type = typeOf(file);
    const key = (typeof raw._id === 'string' && keys.get(raw._id)) || `${type}@${file}`;
    const doc = normalizeValue(raw, keys, singletonIds) as Obj;
    delete doc._id;
    if (type === 'locale') delete doc.referenceId;
    if (Array.isArray(doc.relations)) {
      doc.relations = [...doc.relations].sort((a, b) => String((a as Obj).node).localeCompare(String((b as Obj).node)));
    }
    docs.push({ key, type, doc });
  }
  return docs.sort((a, b) => a.key.localeCompare(b.key));
}

/** Who changed a resource last in Cognigy, and when (Unix seconds). Never written to files. */
export interface ChangeAuthor {
  userId: string;
  at?: number;
}

/** A user id that is no person: the platform's own changes. */
const SYSTEM_USER = /^0+$/;

/** The raw `lastChangedBy` / `lastChanged` of a resource, if it names a person. */
export function changeAuthorOf(raw: unknown): ChangeAuthor | undefined {
  if (!isObj(raw) || typeof raw.lastChangedBy !== 'string' || !/^[0-9a-f]{24}$/.test(raw.lastChangedBy) || SYSTEM_USER.test(raw.lastChangedBy)) return undefined;
  const at = typeof raw.lastChanged === 'number' && raw.lastChanged > 0 ? raw.lastChanged : undefined;
  return { userId: raw.lastChangedBy, ...(at ? { at: at > 1e11 ? Math.floor(at / 1000) : at } : {}) };
}

/**
 * Stable key -> who changed the resource last (`cgy pull` names them as commit
 * authors). Flow parts (charts, nodes, flow settings, states, intents) carry
 * no editor of their own; the platform marks their flow as changed instead,
 * so they get the flow's.
 */
export function changeAuthors(pkg: PackageFiles): Map<string, ChangeAuthor> {
  const keys = buildKeyMap(pkg);
  const out = new Map<string, ChangeAuthor>();
  const keyOf = (file: string, raw: Obj) => (typeof raw._id === 'string' && keys.get(raw._id)) || `${typeOf(file)}@${file}`;
  const orphans: Array<[string, string]> = [];
  for (const [file, raw] of Object.entries(pkg)) {
    if (file === 'index.json' || !isObj(raw)) continue;
    const author = changeAuthorOf(raw);
    if (author) out.set(keyOf(file, raw), author);
    else {
      const owner = keys.get(String(raw.resourceReference ?? raw.flowReference ?? ''));
      if (owner) orphans.push([keyOf(file, raw), owner]);
    }
  }
  for (const [key, owner] of orphans) {
    const author = out.get(owner);
    if (author) out.set(key, author);
  }
  return out;
}

/** Package-local ids that survived normalization; should always be empty. */
export function leftoverIds(docs: NormalizedDoc[]): string[] {
  const found: string[] = [];
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (isObj(v)) Object.entries(v).forEach(([k, x]) => walk(x, `${path}.${k}`));
    else if (typeof v === 'string' && /^[0-9a-f]{24}$/.test(v)) found.push(`${path} = ${v}`);
  };
  for (const d of docs) walk(d.doc, d.key);
  return found;
}
