import type { ApiClient } from '../api/client.js';
import { readEndpoints, readLocales } from '../api/endpoints.js';
import { readKnowledgeChunks, readKnowledgeSources, readKnowledgeStores, type KnowledgeStoreSummary } from '../api/knowledge.js';
import { canonicalKnowledgeFiles, managedStores, storeDoc, storeKeys } from './knowledge.js';
import { exportPackage, projectInventory, type GraphResource, type PackageFiles } from '../api/packages.js';
import type { KnowledgeConfig, ProjectConfig } from './config.js';
import { renderFiles, serialize } from './files.js';
import { docsFromFiles, readProjectFiles, type LoadedDoc } from './loader.js';
import { normalizeEndpoint } from './endpoints.js';
import { changeAuthorOf, changeAuthors, normalizePackage, type ChangeAuthor, type NormalizedDoc } from './normalize.js';
import { readProjectSettings } from '../api/settings.js';
import { settingsDoc } from './settings.js';
import { applyOverrides } from './overrides.js';

/** The files in git, with the environment's overrides applied. */
export interface DesiredState {
  files: Map<string, string>;
  docs: LoadedDoc[];
  overridden: string[];
}

/** The environment, rendered exactly as `cgy pull` would write it. */
export interface ActualState {
  files: Map<string, string>;
  docs: LoadedDoc[];
  /** Managed resources with their database ids (for deletes and lookups). */
  resources: GraphResource[];
  notManaged: Record<string, number>;
  /** Platform version, from the exported package's index.json. */
  cognigyVersion?: string;
  /** The project's knowledge stores, to resolve `knowledgeStore:<name>` on apply. */
  knowledgeStores: KnowledgeStoreSummary[];
  /** Stores cognigy.yaml manages that the environment does not have (yet). */
  missingStores: string[];
}

export function desiredState(config: ProjectConfig, envName: string, processEnv: NodeJS.ProcessEnv): DesiredState {
  const files = readProjectFiles(config.root);
  canonicalKnowledgeFiles(files);
  const overridden = applyOverrides(files, config, envName, processEnv);
  return { files, docs: docsFromFiles(files), overridden };
}

/** What `pull` and `plan` read from an environment. */
export interface EnvironmentRead {
  docs: NormalizedDoc[];
  /** Managed resources with their database ids; endpoints by name (no referenceId). */
  resources: GraphResource[];
  notManaged: Record<string, number>;
  pkg: PackageFiles;
  /** The project's knowledge stores; agents refer to them by name. */
  knowledgeStores: KnowledgeStoreSummary[];
  /** Store names used more than once: references to them keep the referenceId. */
  ambiguousStores: string[];
  /** Stable key -> who changed the resource last in Cognigy. */
  authors: Map<string, ChangeAuthor>;
  /** Managed stores' chunks that CTXT cannot hold as they are (they change on the first deploy). */
  inexactChunks: string[];
  /** Stores cognigy.yaml manages that the environment does not have. */
  missingStores: string[];
}

/** Exports the managed resources and reads the endpoints (which packages cannot carry). */
export async function readEnvironment(api: ApiClient, projectId: string, label: string, knowledge: KnowledgeConfig = { stores: [] }): Promise<EnvironmentRead> {
  const inventory = await projectInventory(api, projectId);
  const pkg = await exportPackage(api, projectId, inventory.managed.map((r) => r._id), { name: `cgy-${label}` });
  const knowledgeStores = await readKnowledgeStores(api, projectId);
  const stores = storeKeys(knowledgeStores);
  const docs = normalizePackage(pkg, stores.keys);
  const authors = changeAuthors(pkg);
  const resources = [...inventory.managed];

  const endpoints = await readEndpoints(api, projectId);
  if (endpoints.length > 0) {
    const locales = new Map((await readLocales(api, projectId)).map((l) => [l.referenceId, l.name]));
    for (const e of endpoints) {
      const doc = normalizeEndpoint(e, locales);
      docs.push(doc);
      const author = changeAuthorOf(e);
      if (author) authors.set(doc.key, author);
      resources.push({ _id: String(e._id), type: 'endpoint', name: String(e.name) });
    }
  }
  // Project settings are not in packages (spike K5).
  const settings = await readProjectSettings(api, projectId);
  const settingsNormalized = settingsDoc(settings);
  docs.push(settingsNormalized);
  const settingsAuthor = changeAuthorOf(settings);
  if (settingsAuthor) authors.set(settingsNormalized.key, settingsAuthor);
  // Knowledge stores managed in git: each source's chunks as CTXT (not in packages: matched by name).
  const { managed, missing: missingStores } = managedStores(knowledgeStores, knowledge);
  const inexactChunks: string[] = [];
  for (const store of managed) {
    const sources = [];
    for (const so of await readKnowledgeSources(api, store._id)) {
      sources.push({ name: so.name, ...(so.description ? { description: so.description } : {}), ...(so.tags ? { tags: so.tags } : {}), chunks: await readKnowledgeChunks(api, store._id, so._id) });
    }
    const read = storeDoc(store, sources);
    docs.push(read.doc);
    inexactChunks.push(...read.inexact);
  }
  const notManaged = { ...inventory.unmanaged };
  delete notManaged.locale; // locales come along with the resources that use them
  delete notManaged.endpoint;
  // Stores in knowledge.stores are managed (as CTXT files), not left out.
  if (notManaged.knowledgeStore !== undefined) {
    notManaged.knowledgeStore -= managed.length;
    if (notManaged.knowledgeStore <= 0) delete notManaged.knowledgeStore;
  }
  return { docs, resources, notManaged, pkg, knowledgeStores, ambiguousStores: stores.ambiguous, authors, inexactChunks, missingStores };
}

/** The environment's documents as files, the way `plan` compares them with the files in git. */
export function environmentFiles(docs: NormalizedDoc[]): Pick<ActualState, 'files' | 'docs'> {
  const files = new Map([...renderFiles(docs)].map(([p, c]) => [p, serialize(c)]));
  return { files, docs: docsFromFiles(files) };
}

export async function actualState(api: ApiClient, projectId: string, label: string, knowledge?: KnowledgeConfig): Promise<ActualState> {
  const read = await readEnvironment(api, projectId, label, knowledge);
  const { files, docs } = environmentFiles(read.docs);
  const index = read.pkg['index.json'] as { cognigyVersion?: string } | undefined;
  return { files, docs, resources: read.resources, notManaged: read.notManaged, cognigyVersion: index?.cognigyVersion, knowledgeStores: read.knowledgeStores, missingStores: read.missingStores };
}
