import { parse } from 'yaml';
import { toYaml } from './files.js';
import type { LoadedDoc } from './loader.js';

/**
 * Compares the desired state (project files) with the actual state (the
 * environment, rendered exactly as `cgy pull` would write it), resource by
 * resource. Pure: no I/O.
 */

export type FileChange = 'added' | 'changed' | 'removed';

export interface ResourceChange {
  /** Resource folder, e.g. "agents/acme-support" or "project/speech-settings". */
  resource: string;
  files: Array<{ path: string; change: FileChange }>;
}

/** A resource that moved to another folder: same type and referenceId, new path. */
export interface ResourceRename extends ResourceChange {
  /** The folder it has in the environment. `resource` is its folder in the files. */
  from: string;
}

export interface Plan {
  creates: ResourceChange[];
  updates: ResourceChange[];
  renames: ResourceRename[];
  deletes: ResourceChange[];
  unchanged: number;
}

/** Document types that are resources of their own (the rest are parts of one, e.g. flow nodes). */
export const TOP_LEVEL_TYPES = new Set(['aiAgentV2', 'aiAgentV2Persona', 'aiAgentV2Skill', 'aiAgentV2Tool', 'aiAgentV2McpServer', 'largeLanguageModel', 'connection', 'flow']);

/** Resource folder → identity (`type:referenceId`) of the resource in it. */
function identities(docs: LoadedDoc[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of docs) if (TOP_LEVEL_TYPES.has(d.type)) out.set(resourceOf(d.path), d.key);
  return out;
}

/** Which resource a file belongs to: its folder for named resources, the file itself under project/. */
export function resourceOf(path: string): string {
  const parts = path.split('/');
  if (parts[0] === 'project') return path.replace(/\.yaml$/, '');
  return parts.slice(0, 2).join('/');
}

/** How many resources `paths` belong to: what `plan`, `pull`, `validate` and `build` count. */
export function countResources(paths: Iterable<string>): number {
  return new Set([...paths].map(resourceOf)).size;
}

const CONNECTION_FILE = /^connections\/[^/]+\/connection\.yaml$/;

/**
 * The form in which two versions of a file are compared.
 *
 * - YAML by content, not text: quoting, key order and indentation are not
 *   changes (`comment: "x"` and `comment: x` are the same value), and an
 *   empty list is the same as no list.
 * - Connection credentials by field name only: the files hold placeholders
 *   (any variable name), the platform holds encrypted values. Endpoint
 *   secrets likewise: a placeholder equals any placeholder.
 * - Markdown and code exactly: every character matters there.
 */
export function comparable(path: string, text: string): string {
  if (!path.endsWith('.yaml')) return text;
  try {
    const data = parse(text) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return text;
    if (CONNECTION_FILE.test(path) && typeof data.fields === 'object' && data.fields !== null) {
      data.fields = Object.fromEntries(Object.keys(data.fields).sort().map((k) => [k, '<credential>']));
    }
    // Endpoint secrets are placeholders on both sides; the variable name is the files' choice.
    if (data.$kind === 'endpoint') {
      // Newer platform versions add transformer switches (e.g. injectTransformerEnabled: false)
      // that older endpoints lack: a switch that is off equals a missing one.
      const transformer = data.transformer as Record<string, unknown> | undefined;
      if (transformer && typeof transformer === 'object') {
        for (const k of Object.keys(transformer)) if (/TransformerEnabled$/.test(k) && transformer[k] === false) delete transformer[k];
      }
      return toYaml(sortDeep(maskPlaceholders(data)) as Record<string, unknown>);
    }
    return toYaml(sortDeep(data) as Record<string, unknown>);
  } catch {
    // unparsable files are compared as text and reported by the loader
    return text;
  }
}

function maskPlaceholders(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith('${env:') ? '<secret>' : value;
  if (Array.isArray(value)) return value.map(maskPlaceholders);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskPlaceholders(v)]));
  return value;
}

/** Sorted keys; empty values dropped: the platform omits some empty lists, so an empty list (`bundledTools: []`), no value (`bundledTools:`) and a missing key are the same. */
function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .filter((k) => {
        const v = (value as Record<string, unknown>)[k];
        return v !== null && !(Array.isArray(v) && v.length === 0);
      });
    return Object.fromEntries(entries.map((k) => [k, sortDeep((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** `desired` = files in git (after overrides), `actual` = the environment rendered as files. */
/**
 * With `docs`, a resource whose folder changed (same identity, new folder) is a
 * rename, not a create plus a delete.
 */
export function computePlan(desired: Map<string, string>, actual: Map<string, string>, docs?: { desired: LoadedDoc[]; actual: LoadedDoc[] }): Plan {
  const group = (files: Map<string, string>) => {
    const g = new Map<string, Map<string, string>>();
    for (const [path, text] of files) {
      if (path.endsWith('.gitkeep')) continue;
      const r = resourceOf(path);
      if (!g.has(r)) g.set(r, new Map());
      g.get(r)?.set(path, text);
    }
    return g;
  };
  const want = group(desired);
  const have = group(actual);
  const plan: Plan = { creates: [], updates: [], renames: [], deletes: [], unchanged: 0 };

  // Renames: a folder only in the files and one only in the environment, holding the same resource.
  const renamedFrom = new Map<string, string>();
  if (docs) {
    const haveIds = new Map([...identities(docs.actual)].map(([folder, key]) => [key, folder]));
    for (const [folder, key] of identities(docs.desired)) {
      const from = haveIds.get(key);
      if (from && from !== folder && !have.has(folder) && !want.has(from)) renamedFrom.set(folder, from);
    }
  }
  const renamedAway = new Set(renamedFrom.values());

  for (const resource of [...new Set([...want.keys(), ...have.keys()])].sort()) {
    const w = want.get(resource);
    const from = renamedFrom.get(resource);
    if (renamedAway.has(resource)) continue;
    if (w && from) {
      const h = have.get(from) as Map<string, string>;
      const local = (p: string, base: string) => p.slice(base.length + 1);
      const theirs = new Map([...h].map(([p, text]) => [local(p, from), text]));
      const files: ResourceChange['files'] = [];
      for (const name of [...new Set([...[...w.keys()].map((p) => local(p, resource)), ...theirs.keys()])].sort()) {
        const path = `${resource}/${name}`;
        const mine = w.get(path);
        const other = theirs.get(name);
        if (other === undefined) files.push({ path, change: 'added' });
        else if (mine === undefined) files.push({ path, change: 'removed' });
        else if (comparable(path, mine) !== comparable(path, other)) files.push({ path, change: 'changed' });
      }
      plan.renames.push({ resource, from, files });
      continue;
    }
    const h = have.get(resource);
    if (w && !h) {
      plan.creates.push({ resource, files: [...w.keys()].sort().map((path) => ({ path, change: 'added' as const })) });
    } else if (!w && h) {
      plan.deletes.push({ resource, files: [...h.keys()].sort().map((path) => ({ path, change: 'removed' as const })) });
    } else if (w && h) {
      const files: ResourceChange['files'] = [];
      for (const path of [...new Set([...w.keys(), ...h.keys()])].sort()) {
        if (!h.has(path)) files.push({ path, change: 'added' });
        else if (!w.has(path)) files.push({ path, change: 'removed' });
        else if (comparable(path, w.get(path) as string) !== comparable(path, h.get(path) as string)) files.push({ path, change: 'changed' });
      }
      if (files.length > 0) plan.updates.push({ resource, files });
      else plan.unchanged++;
    }
  }
  return plan;
}

export function hasChanges(plan: Plan): boolean {
  return plan.creates.length + plan.updates.length + plan.renames.length + plan.deletes.length > 0;
}

function fileList(c: ResourceChange): string {
  return c.files.map((f) => `${f.change === 'changed' ? '' : f.change === 'added' ? '+' : '-'}${f.path.slice(c.resource.length + 1) || f.path}`).join(', ');
}

function counts(plan: Plan): string {
  const parts = [`${plan.creates.length} to create`, `${plan.updates.length} to update`];
  if (plan.renames.length > 0) parts.push(`${plan.renames.length} to rename`);
  parts.push(`${plan.deletes.length} to delete`);
  return parts.join(', ');
}

/** `style.mark` colours the `+ ~ > -` marks (Output's style; plain without one). */
export function renderPlanText(plan: Plan, heading: string, style?: { mark(sign: string): string }): string {
  const mark = style ? (sign: string) => style.mark(sign) : (sign: string) => sign;
  const lines = [heading];
  for (const c of plan.creates) lines.push(`  ${mark('+')} ${c.resource}`);
  for (const u of plan.updates) lines.push(`  ${mark('~')} ${u.resource}  (${fileList(u)})`);
  for (const r of plan.renames) lines.push(`  ${mark('>')} ${r.from} -> ${r.resource}${r.files.length > 0 ? `  (${fileList(r)})` : ''}`);
  for (const d of plan.deletes) lines.push(`  ${mark('-')} ${d.resource}`);
  lines.push(hasChanges(plan) ? `${counts(plan)}, ${plan.unchanged} unchanged.` : `No changes (${plan.unchanged} resources unchanged).`);
  return lines.join('\n');
}

export function renderPlanMarkdown(plan: Plan, heading: string): string {
  if (!hasChanges(plan)) return `### ${heading}\n\nNo changes. ${plan.unchanged} resources unchanged.\n`;
  const rows = [
    ...plan.creates.map((c) => `| ➕ create | \`${c.resource}\` | ${c.files.length} files |`),
    ...plan.updates.map((u) => `| ✏️ update | \`${u.resource}\` | ${u.files.map((f) => `\`${f.path.slice(u.resource.length + 1) || f.path}\`${f.change === 'changed' ? '' : ` (${f.change})`}`).join(', ')} |`),
    ...plan.renames.map((r) => `| ↪️ rename | \`${r.from}\` → \`${r.resource}\` | ${r.files.map((f) => `\`${f.path.slice(r.resource.length + 1)}\`${f.change === 'changed' ? '' : ` (${f.change})`}`).join(', ')} |`),
    ...plan.deletes.map((d) => `| 🗑️ delete | \`${d.resource}\` | |`),
  ];
  return [
    `### ${heading}`,
    '',
    `${counts(plan).replace(/(\d+)/g, '**$1**')}, ${plan.unchanged} unchanged.`,
    '',
    '| Action | Resource | Files |',
    '|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}
