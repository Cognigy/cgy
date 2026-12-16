import { CgyError, ExitCode } from '../errors.js';
import type { KnowledgeStoreSummary } from '../api/knowledge.js';
import type { KnowledgeConfig } from './config.js';
import { canonicalCtxt, inexactChunk, renderCtxt, type CtxtChunk } from './ctxt.js';
import type { NormalizedDoc } from './normalize.js';

/**
 * Knowledge stores are referred to by name in the files (SPEC.md §13 Q7):
 * `knowledgeStore:<name>`. A store created through the API gets its own
 * referenceId in each environment, so agents, tools and flow nodes that use
 * a store are resolved by name per environment, like locales. Pure: no I/O.
 */

export const STORE_PREFIX = 'knowledgeStore:';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function storeKey(name: string): string {
  return `${STORE_PREFIX}${name}`;
}

/**
 * For pull: a store's referenceId → `knowledgeStore:<name>`. Stores whose
 * name is not unique in the project keep their referenceId (and are listed in
 * `ambiguous`): a name would not say which one is meant.
 */
export function storeKeys(stores: KnowledgeStoreSummary[]): { keys: Map<string, string>; ambiguous: string[] } {
  const count = new Map<string, number>();
  for (const s of stores) count.set(s.name, (count.get(s.name) ?? 0) + 1);
  const keys = new Map<string, string>();
  for (const s of stores) if (count.get(s.name) === 1) keys.set(s.referenceId, storeKey(s.name));
  return { keys, ambiguous: [...count].filter(([, n]) => n > 1).map(([name]) => name) };
}

/** Names of the stores the documents refer to, with where. */
export function storeReferences(docs: Array<{ key: string; doc: Obj }>): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  const walk = (v: unknown, where: string): void => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, where));
    else if (isObj(v)) Object.values(v).forEach((x) => walk(x, where));
    else if (typeof v === 'string' && v.startsWith(STORE_PREFIX)) {
      const name = v.slice(STORE_PREFIX.length);
      refs.set(name, [...new Set([...(refs.get(name) ?? []), where])]);
    }
  };
  for (const d of docs) walk(d.doc, d.key);
  return refs;
}

/** Whether a document refers to one of the named stores. */
export function refersTo(doc: { key: string; doc: Obj }, names: Set<string>): boolean {
  return [...storeReferences([doc]).keys()].some((n) => names.has(n));
}

/**
 * For apply: `knowledgeStore:<name>` → the referenceId of the store with that
 * name in the target environment. Every referenced store must exist there
 * exactly once; otherwise nothing is changed.
 */
export function resolveStores<T extends { key: string; doc: Obj }>(docs: T[], stores: KnowledgeStoreSummary[], environment: string, pending: Set<string> = new Set()): T[] {
  const byName = new Map<string, KnowledgeStoreSummary[]>();
  for (const s of stores) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  const refs = storeReferences(docs);
  // Stores this apply creates (managed in git) are resolved once they exist.
  const missing = [...refs].filter(([name]) => !byName.has(name) && !pending.has(name));
  const ambiguous = [...refs].filter(([name]) => (byName.get(name)?.length ?? 0) > 1);
  if (missing.length > 0 || ambiguous.length > 0) {
    const lines = [
      ...missing.map(([name, by]) => `  - '${name}' does not exist in '${environment}' (used by ${by.join(', ')})`),
      ...ambiguous.map(([name, by]) => `  - '${name}' exists more than once in '${environment}' (used by ${by.join(', ')})`),
    ];
    throw new CgyError(`Knowledge stores are referred to by name, and these cannot be found:\n${lines.join('\n')}`, ExitCode.Error, {
      code: 'apply.knowledge_store',
      hint: `Create the store in '${environment}' or copy it there (cgy knowledge copy), and keep store names unique per project.`,
      details: { missing: missing.map(([n]) => n), ambiguous: ambiguous.map(([n]) => n) },
    });
  }
  const swap = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(swap);
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
    if (typeof v === 'string' && v.startsWith(STORE_PREFIX)) return byName.get(v.slice(STORE_PREFIX.length))?.[0]?.referenceId ?? v;
    return v;
  };
  return docs.map((d) => ({ ...d, doc: swap(d.doc) as Obj }));
}

// --- Knowledge stores managed in git (knowledge.stores) ------------------------------

export const STORE_DOC_TYPE = 'knowledgeStore';
export const storeDocKey = (name: string): string => `${STORE_DOC_TYPE}#${name}`;

/** The project's stores that cognigy.yaml manages in git; names it lists that the project does not have. */
export function managedStores(stores: KnowledgeStoreSummary[], config: KnowledgeConfig): { managed: KnowledgeStoreSummary[]; missing: string[] } {
  if (config.stores === 'all') return { managed: stores, missing: [] };
  const names = config.stores;
  return { managed: stores.filter((s) => names.includes(s.name)), missing: names.filter((n) => !stores.some((s) => s.name === n)) };
}

export interface SourceContent {
  name: string;
  description?: string;
  tags?: string[];
  chunks: Array<CtxtChunk & { disabled?: boolean }>;
}

/**
 * A managed store as one document: its settings and each source as CTXT
 * (sources sorted by name). `inexact` lists chunks that CTXT cannot hold as
 * they are (spike C3): they change on the first deploy from git.
 */
export function storeDoc(store: KnowledgeStoreSummary, sources: SourceContent[]): { doc: NormalizedDoc; inexact: string[] } {
  const inexact: string[] = [];
  const out = [...sources]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => {
      s.chunks.forEach((c, i) => {
        const why = inexactChunk(c);
        if (why) inexact.push(`${store.name} / ${s.name}, chunk ${i + 1}: ${why}`);
      });
      return { name: s.name, ...(s.description ? { description: s.description } : {}), content: renderCtxt({ ...(s.tags ? { tags: s.tags } : {}), chunks: s.chunks }) };
    });
  const doc: Obj = { name: store.name };
  if (store.description) doc.description = store.description;
  if (store.language) doc.language = store.language;
  doc.sources = out;
  return { doc: { key: storeDocKey(store.name), type: STORE_DOC_TYPE, doc }, inexact };
}

/** CTXT files in the store folders, in their canonical form, so formatting alone is never a change. */
export function canonicalKnowledgeFiles(files: Map<string, string>): void {
  for (const [path, text] of files) if (/^knowledge-stores\/[^/]+\/.+\.ctxt$/.test(path)) files.set(path, canonicalCtxt(text));
}

export interface SourceChange {
  name: string;
  description?: string;
  content: string;
}

/**
 * What apply does to one managed store: create it, change its settings, and
 * replace the sources whose content changed (delete and upload again, matched
 * by name), delete the sources git does not have. Chunks are never edited one
 * by one: the platform chunks and embeds each upload.
 */
export function storeChanges(desired: Obj, actual: Obj | undefined): { create: boolean; settings: Obj; upload: SourceChange[]; remove: string[] } {
  const sourcesOf = (d: Obj | undefined): SourceChange[] => (Array.isArray(d?.sources) ? (d.sources as Obj[]).map((s) => ({ name: String(s.name), ...(s.description ? { description: String(s.description) } : {}), content: canonicalCtxt(String(s.content ?? '')) })) : []);
  const want = sourcesOf(desired);
  const have = new Map(sourcesOf(actual).map((s) => [s.name, s]));
  const settings: Obj = {};
  for (const f of ['description', 'language'] as const) if (actual && desired[f] !== undefined && desired[f] !== actual[f]) settings[f] = desired[f];
  return {
    create: !actual,
    settings,
    upload: want.filter((s) => have.get(s.name)?.content !== s.content || have.get(s.name)?.description !== s.description),
    remove: [...have.keys()].filter((n) => !want.some((s) => s.name === n)),
  };
}
