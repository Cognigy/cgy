import { CgyError, ExitCode } from '../errors.js';
import type { KnowledgeSourceSummary, KnowledgeStoreSummary } from '../api/knowledge.js';
import type { PackageFiles } from '../api/packages.js';

/**
 * `cgy knowledge copy` (SPEC.md §13 Q7): a whole knowledge store, copied from
 * one environment to another by package, vectors included (spike D5). The
 * target store becomes an exact copy. Pure: no I/O.
 */

/** Finds the one store with this name; none or several is an error. */
export function storeNamed(stores: KnowledgeStoreSummary[], name: string, environment: string): KnowledgeStoreSummary {
  const matches = stores.filter((s) => s.name === name);
  if (matches.length === 1) return matches[0] as KnowledgeStoreSummary;
  if (matches.length === 0) {
    throw new CgyError(`'${environment}' has no knowledge store named '${name}'`, ExitCode.Error, {
      code: 'knowledge.store_not_found',
      details: { stores: stores.map((s) => s.name) },
    });
  }
  throw new CgyError(`'${environment}' has ${matches.length} knowledge stores named '${name}'; rename them so the name is unique`, ExitCode.Error, { code: 'knowledge.store_ambiguous' });
}

export type CopyAction =
  /** No store of that name in the target. */
  | { kind: 'create' }
  /** The same store (same referenceId): replaced in place. */
  | { kind: 'replace'; target: KnowledgeStoreSummary }
  /** A different store with that name (made in the target): deleted, then the copy is imported. */
  | { kind: 'replace-other'; target: KnowledgeStoreSummary };

export function copyAction(source: KnowledgeStoreSummary, targetStores: KnowledgeStoreSummary[], environment: string): CopyAction {
  const sameName = targetStores.filter((s) => s.name === source.name);
  if (sameName.length > 1) throw new CgyError(`'${environment}' has ${sameName.length} knowledge stores named '${source.name}'; rename them so the name is unique`, ExitCode.Error, { code: 'knowledge.store_ambiguous' });
  const same = targetStores.find((s) => s.referenceId === source.referenceId);
  if (same && same.name !== source.name && sameName.length > 0) {
    throw new CgyError(`'${environment}' has this store under the name '${same.name}' and another store named '${source.name}'`, ExitCode.Error, { code: 'knowledge.store_ambiguous' });
  }
  if (same) return { kind: 'replace', target: same };
  const other = sameName[0];
  return other ? { kind: 'replace-other', target: other } : { kind: 'create' };
}

/** The store's files of an export: the store, its sources and chunks (an export also carries project settings). */
export function storeFiles(pkg: PackageFiles): PackageFiles {
  return Object.fromEntries(Object.entries(pkg).filter(([p]) => p === 'index.json' || /^knowledge(Store|Source|Chunk)\//.test(p)));
}

/** The embedding models the exported chunks were embedded with. */
export function chunkModels(pkg: PackageFiles): string[] {
  const models = new Set<string>();
  for (const [p, doc] of Object.entries(pkg)) {
    if (!p.startsWith('knowledgeChunk/')) continue;
    const model = (doc as { embedding?: { model?: unknown } } | undefined)?.embedding?.model;
    if (typeof model === 'string' && model) models.add(model);
  }
  return [...models].sort();
}

/** Vectors only fit the model they were made with (spike D6). */
export function checkModels(models: string[], target: { modelType: string } | undefined, environment: string): void {
  if (!target) {
    throw new CgyError(`'${environment}' has no Knowledge Search model set, so it cannot hold a knowledge store`, ExitCode.Error, {
      code: 'knowledge.no_model',
      hint: `Set one in '${environment}' (Settings > Generative AI > Knowledge Search): the same embedding model as the source.`,
    });
  }
  const other = models.filter((m) => m !== target.modelType);
  if (other.length > 0) {
    throw new CgyError(`The store was embedded with ${other.join(', ')}, but '${environment}' searches knowledge with ${target.modelType}: the copied vectors would not match`, ExitCode.Error, {
      code: 'knowledge.model_mismatch',
      hint: `Use the same embedding model in both environments.`,
    });
  }
}

export interface CopySummary {
  store: string;
  sources: Array<Pick<KnowledgeSourceSummary, 'name' | 'type' | 'chunkCount'>>;
}

/** Sources that differ between the source store and the copy (name, type, chunk count). */
export function differences(expected: CopySummary['sources'], actual: CopySummary['sources']): string[] {
  const key = (s: CopySummary['sources'][number]) => `${s.name} (${s.type}, ${s.chunkCount} chunks)`;
  const a = new Set(expected.map(key));
  const b = new Set(actual.map(key));
  return [...[...a].filter((x) => !b.has(x)).map((x) => `missing: ${x}`), ...[...b].filter((x) => !a.has(x)).map((x) => `unexpected: ${x}`)];
}
