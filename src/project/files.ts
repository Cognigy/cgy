import { Document } from 'yaml';
import type { NormalizedDoc } from './normalize.js';

/**
 * Turns normalized documents into project files (SPEC.md §6). Pure: no I/O.
 *
 * - One folder per named resource: agents/<slug>/agent.yaml, …
 * - A flow's parts live in its folder: chart, settings, states, intents, nodes.
 * - Long text goes to Markdown files and code to .ts files; the YAML points at
 *   them with `{ $file: <name> }`.
 * - Connection credentials become ${env:…} placeholders (R7).
 */

/** Folder and file name per resource type. */
export const RESOURCE_LAYOUT: Record<string, { folder: string; file: string }> = {
  aiAgentV2: { folder: 'agents', file: 'agent' },
  aiAgentV2Persona: { folder: 'personas', file: 'persona' },
  aiAgentV2Skill: { folder: 'skills', file: 'skill' },
  aiAgentV2Tool: { folder: 'tools', file: 'tool' },
  aiAgentV2McpServer: { folder: 'mcp-servers', file: 'mcp-server' },
  largeLanguageModel: { folder: 'llms', file: 'llm' },
  connection: { folder: 'connections', file: 'connection' },
  flow: { folder: 'flows', file: 'flow' },
  // Not in packages: read and written through the REST API, matched by name (see endpoints.ts).
  endpoint: { folder: 'endpoints', file: 'endpoint' },
  // Managed knowledge stores (knowledge.stores): one CTXT file per source, through the REST API.
  knowledgeStore: { folder: 'knowledge-stores', file: 'store' },
};

/** Top-level folders `cgy pull` owns: files in them that it does not write are removed. */
export const MANAGED_ROOTS = [...new Set(Object.values(RESOURCE_LAYOUT).map((l) => l.folder)), 'project'];

/** Marks a file's resource type. Platform fields never start with `$`. */
export const KIND_KEY = '$kind';

export type FileContent = { kind: 'yaml'; data: Record<string, unknown> } | { kind: 'text'; text: string };
export type FileSet = Map<string, FileContent>;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function slug(value: string, fallback = 'item'): string {
  const s = value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s || fallback;
}

/** CGY_CONNECTION_<NAME>_<FIELD>, e.g. "Open AI" + apiKey -> CGY_CONNECTION_OPEN_AI_APIKEY. */
export function connectionVariable(connectionSlug: string, field: string): string {
  const up = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `CGY_CONNECTION_${up(connectionSlug)}_${up(field)}`;
}

function refOf(key: string): string {
  return key.includes(':') ? (key.split(':')[1] as string) : key;
}

function short(key: string): string {
  return refOf(key).replace(/-/g, '').slice(0, 8);
}

function nameOf(doc: Obj): string | undefined {
  if (typeof doc.name === 'string') return doc.name;
  const first = Array.isArray(doc.localizedData) ? doc.localizedData[0] : undefined;
  if (isObj(first) && typeof first.name === 'string') return first.name;
  if (typeof doc.label === 'string') return doc.label;
  return undefined;
}

/** Locale name from `localeRef:en-US` / `locale:en-US`. */
function localeName(value: unknown): string | undefined {
  return typeof value === 'string' && /^locale(Ref)?:/.test(value) ? value.slice(value.indexOf(':') + 1) : undefined;
}

/**
 * A locale name as part of a file name. Usual names stay as they are
 * (`en-US`); any other name is slugged, so that a name with `/`, `..` or a
 * space never becomes a path. Two locales that end up with the same part get
 * a number, so that neither file overwrites the other.
 */
function localePart(loc: string, used: Set<string>): string {
  const base = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(loc) ? loc : slug(loc, 'locale');
  let part = base;
  for (let i = 2; used.has(part.toLowerCase()); i++) part = `${base}-${i}`;
  used.add(part.toLowerCase());
  return part;
}

export function renderFiles(docs: NormalizedDoc[]): FileSet {
  return renderFilesWithOwners(docs).files;
}

/** A FileSet that records which document wrote each file. */
class OwnedFiles extends Map<string, FileContent> {
  readonly owners = new Map<string, string>();
  current?: string;
  override set(path: string, content: FileContent): this {
    if (this.current !== undefined) this.owners.set(path, this.current);
    return super.set(path, content);
  }
}

/** The files, and for each file the stable key of the document it comes from. */
export function renderFilesWithOwners(docs: NormalizedDoc[]): { files: FileSet; owners: Map<string, string> } {
  const files = new OwnedFiles();

  // Folder per named resource; on a name clash the later key gets a short id suffix.
  const folderOf = new Map<string, string>();
  const taken = new Set<string>();
  for (const d of docs) {
    const layout = RESOURCE_LAYOUT[d.type];
    if (!layout) continue;
    let dir = `${layout.folder}/${slug(nameOf(d.doc) ?? refOf(d.key), d.type)}`;
    if (taken.has(dir)) dir = `${dir}-${short(d.key)}`;
    taken.add(dir);
    folderOf.set(d.key, dir);
  }

  const flowDir = (ownerKey: unknown): string | undefined => (typeof ownerKey === 'string' ? folderOf.get(ownerKey) : undefined);

  for (const d of docs) {
    files.current = d.key;
    const doc: Obj = structuredClone(d.doc);
    const layout = RESOURCE_LAYOUT[d.type];
    let path: string;

    if (layout) {
      const dir = folderOf.get(d.key) as string;
      path = `${dir}/${layout.file}.yaml`;
      extractText(d.type, doc, dir, files);
      if (d.type === 'endpoint' && isObj(doc.transformer) && typeof doc.transformer.transformer === 'string') {
        files.set(`${dir}/transformer.ts`, { kind: 'text', text: doc.transformer.transformer });
        doc.transformer.transformer = { $file: 'transformer.ts' };
      }
      if (d.type === 'knowledgeStore' && Array.isArray(doc.sources)) {
        const used = new Set<string>();
        for (const source of doc.sources as Obj[]) {
          let file = `${slug(String(source.name ?? 'source'), 'source')}.ctxt`;
          for (let i = 2; used.has(file); i++) file = `${slug(String(source.name ?? 'source'), 'source')}-${i}.ctxt`;
          used.add(file);
          files.set(`${dir}/${file}`, { kind: 'text', text: String(source.content ?? '') });
          source.content = { $file: file };
        }
      }
      if (d.type === 'connection' && isObj(doc.fields)) {
        const name = dir.split('/')[1] as string;
        doc.fields = Object.fromEntries(Object.keys(doc.fields).sort().map((f) => [f, `\${env:${connectionVariable(name, f)}}`]));
      }
    } else if (d.type === 'chart' || d.type === 'flowSettings') {
      const owner = d.key.slice(d.key.indexOf('@') + 1);
      const dir = flowDir(owner) ?? `flows/_orphans/${short(owner)}`;
      path = `${dir}/${d.type === 'chart' ? 'chart' : 'settings'}.yaml`;
    } else if (d.type === 'flowState') {
      const dir = flowDir(doc.flowReference) ?? 'flows/_orphans';
      path = `${dir}/states/${slug(String(doc.name ?? 'state'))}-${short(d.key)}.yaml`;
    } else if (d.type === 'intentTrainGroup') {
      const dir = flowDir(doc.flowReference) ?? 'flows/_orphans';
      path = `${dir}/intents/${slug(localeName(doc.localeReference) ?? 'locale')}-${short(d.key)}.yaml`;
    } else if (d.type === 'nodeData') {
      const dir = flowDir(doc.resourceReference) ?? 'flows/_orphans';
      const base = `${slug(String(doc.label ?? doc.type ?? 'node'), 'node')}-${short(d.key)}`;
      path = `${dir}/nodes/${base}.yaml`;
      extractCode(doc, dir, base, files);
    } else if (d.type === 'locale') {
      path = `project/locales/${slug(String(doc.name ?? 'locale'))}.yaml`;
    } else if (d.type === 'vgProjectSpeechSettings') {
      path = 'project/speech-settings.yaml';
    } else if (d.type === 'projectSettings') {
      path = 'project/settings.yaml';
    } else {
      path = `project/other/${slug(d.type)}/${slug(d.key)}.yaml`;
    }

    // `$kind`, not `kind`: platform resources have their own `kind` field (e.g. flows).
    files.set(path, { kind: 'yaml', data: { [KIND_KEY]: d.type, ...doc } });
  }

  files.current = undefined;
  return { files, owners: files.owners };
}

/** Long text fields that are easier to review as Markdown. */
const TEXT_FIELDS: Record<string, string[]> = {
  aiAgentV2: ['instructions', 'description'],
  aiAgentV2Skill: ['instructions'],
  aiAgentV2Persona: ['description'],
};

function extractText(type: string, doc: Obj, dir: string, files: FileSet): void {
  const fields = TEXT_FIELDS[type];
  if (!fields) return;
  // Agents keep their text per locale in localizedData.
  if (Array.isArray(doc.localizedData)) {
    const many = doc.localizedData.length > 1;
    const used = new Set<string>();
    for (const entry of doc.localizedData) {
      if (!isObj(entry)) continue;
      const name0 = localeName(entry.localeReferenceId ?? entry.localeReference);
      const loc = many && name0 ? localePart(name0, used) : undefined;
      for (const f of fields) {
        if (typeof entry[f] !== 'string') continue;
        const name = loc ? `${f}.${loc}.md` : `${f}.md`;
        files.set(`${dir}/${name}`, { kind: 'text', text: entry[f] as string });
        entry[f] = { $file: name };
      }
    }
    return;
  }
  for (const f of fields) {
    if (typeof doc[f] !== 'string') continue;
    files.set(`${dir}/${f}.md`, { kind: 'text', text: doc[f] as string });
    doc[f] = { $file: `${f}.md` };
  }
}

/** Code node source -> flows/<flow>/code/<node>.ts; the node file sits in flows/<flow>/nodes/. */
function extractCode(doc: Obj, flowDir: string, base: string, files: FileSet): void {
  if (doc.type !== 'code' || !Array.isArray(doc.localizedData)) return;
  const many = doc.localizedData.length > 1;
  const used = new Set<string>();
  for (const entry of doc.localizedData) {
    if (!isObj(entry) || !isObj(entry.config) || typeof entry.config.code !== 'string') continue;
    const name = localeName(entry.localeReference);
    const loc = many && name ? localePart(name, used) : undefined;
    const file = loc ? `${base}.${loc}.ts` : `${base}.ts`;
    files.set(`${flowDir}/code/${file}`, { kind: 'text', text: entry.config.code });
    entry.config.code = { $file: `../code/${file}` };
  }
}

/** Deterministic YAML: `$kind` first, all other keys sorted, no line folding. */
export function toYaml(data: Record<string, unknown>): string {
  const doc = new Document(data, {
    sortMapEntries: (a, b) => {
      const ka = String(a.key);
      const kb = String(b.key);
      if (ka === KIND_KEY) return -1;
      if (kb === KIND_KEY) return 1;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    },
  });
  return doc.toString({ lineWidth: 0, minContentWidth: 0 });
}

export function serialize(content: FileContent): string {
  return content.kind === 'yaml' ? toYaml(content.data) : content.text;
}
