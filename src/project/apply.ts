import type { GraphResource } from '../api/packages.js';
import { DELETE_ORDER, canDelete } from '../api/resources.js';
import type { LoadedDoc } from './loader.js';
import type { NormalizedDoc } from './normalize.js';
import { TOP_LEVEL_TYPES, resourceOf, type Plan } from './plan.js';

/** What `cgy apply` will do, decided from the plan. Pure: no I/O. */
export interface ApplyActions {
  /** Documents to put into the package and import. */
  importDocs: NormalizedDoc[];
  /** Keys of imported documents that already exist in the environment: imported with "replace". */
  existingKeys: Set<string>;
  /** Connections new to the environment: their credentials must be set after the import. */
  newConnections: LoadedDoc[];
  /**
   * Every connection in the files that already exists in the environment.
   * Never imported (that would overwrite its credentials); its credentials are
   * set when the environment provides all its variables (key rotation).
   */
  existingConnections: LoadedDoc[];
  /** Locales in the files that the environment does not have: created through the API before any import. */
  newLocales: LoadedDoc[];
  /** Flows whose Code nodes must be re-saved so the platform compiles them (R17). */
  compileFlows: string[];
  /** Resources to delete, in a safe order. */
  deletes: Array<{ resource: string; type: string; id: string; name: string }>;
  /** Changes apply cannot make, with the reason. */
  unsupported: Array<{ resource: string; reason: string }>;
  /** Endpoints, through the REST API (no referenceId, so never in packages), matched by name. */
  endpoints: {
    creates: LoadedDoc[];
    updates: Array<{ doc: LoadedDoc; id: string }>;
    deletes: Array<{ resource: string; id: string; name: string }>;
  };
  /** Project settings to set through the API (not in packages), when they changed. */
  settings: LoadedDoc | undefined;
  /** Managed knowledge stores to create or change through the API (knowledge.stores). */
  knowledge: LoadedDoc[];
  /** Managed knowledge stores whose folder was removed from git: deleted. */
  knowledgeDeletes: Array<{ resource: string; name: string }>;
}

export function decideActions(plan: Plan, desired: LoadedDoc[], actual: LoadedDoc[], resources: GraphResource[]): ApplyActions {
  const actualKeys = new Set(actual.map((d) => d.key));
  const changed = new Set([...plan.creates, ...plan.updates].map((c) => c.resource));
  const actions: ApplyActions = {
    importDocs: [],
    existingKeys: new Set(),
    newConnections: [],
    existingConnections: [],
    newLocales: [],
    compileFlows: [],
    deletes: [],
    unsupported: [],
    endpoints: { creates: [], updates: [], deletes: [] },
    settings: undefined,
    knowledge: [],
    knowledgeDeletes: [],
  };
  const endpointId = new Map(resources.filter((r) => r.type === 'endpoint').map((r) => [r.name, r._id]));

  for (const r of plan.renames) {
    // The folder follows the resource's name: moving only the folder changes nothing in the environment.
    if (r.files.length > 0) changed.add(r.resource);
    else actions.unsupported.push({ resource: r.resource, reason: `only the folder changed; it follows the resource's name (pull puts it at ${r.from}). Change the name in the file instead` });
  }

  for (const doc of desired) {
    const resource = resourceOf(doc.path);
    if (!changed.has(resource)) continue;
    if (doc.type === 'endpoint') {
      const id = endpointId.get(String(doc.doc.name));
      if (id) actions.endpoints.updates.push({ doc, id });
      else actions.endpoints.creates.push(doc);
      continue;
    }
    if (doc.type === 'projectSettings') {
      actions.settings = doc;
      continue;
    }
    if (doc.type === 'knowledgeStore') {
      actions.knowledge.push(doc);
      continue;
    }
    if (doc.type === 'locale') {
      // Locales are mapped on import, not imported (the platform's import dialog does the same).
      // A missing one is created first: the import would map its texts onto the primary locale.
      if (actualKeys.has(doc.key)) actions.unsupported.push({ resource, reason: 'existing locales are not changed by apply; edit them in Cognigy' });
      else actions.newLocales.push(doc);
      continue;
    }
    if (doc.type === 'connection') {
      if (actualKeys.has(doc.key)) {
        // Credentials are compared by name only, so a planned update here is a settings change.
        actions.unsupported.push({ resource, reason: 'connection settings other than credentials are not changed by apply (credentials are set from the environment); change them in Cognigy' });
        continue;
      }
      actions.newConnections.push(doc);
    }
    actions.importDocs.push(doc);
    if (actualKeys.has(doc.key)) actions.existingKeys.add(doc.key);
    if (doc.type === 'flow' && typeof doc.doc.referenceId === 'string') actions.compileFlows.push(doc.doc.referenceId);
  }

  for (const doc of desired) {
    if (doc.type === 'connection' && actualKeys.has(doc.key)) actions.existingConnections.push(doc);
  }

  // Flows need their locale in the package so the import can map it.
  if (actions.importDocs.length > 0) {
    for (const doc of desired) if (doc.type === 'locale') actions.importDocs.push(doc);
  }

  // A resource that moved to another folder (renamed) is created at the new path and
  // deleted at the old one in the plan, but it is the same resource: the import
  // replaces it, so deleting the old path would delete what was just imported.
  const desiredKeys = new Set(desired.map((d) => d.key));
  const idOf = new Map(resources.filter((r) => r.referenceId).map((r) => [`${r.type}:${r.referenceId}`, r]));
  const deletes: ApplyActions['deletes'] = [];
  for (const d of plan.deletes) {
    const endpoint = actual.find((doc) => doc.type === 'endpoint' && resourceOf(doc.path) === d.resource);
    if (endpoint) {
      const id = endpointId.get(String(endpoint.doc.name));
      if (id) actions.endpoints.deletes.push({ resource: d.resource, id, name: String(endpoint.doc.name) });
      continue;
    }
    const store = actual.find((doc) => doc.type === 'knowledgeStore' && resourceOf(doc.path) === d.resource);
    if (store) {
      if (!desired.some((doc) => doc.key === store.key)) actions.knowledgeDeletes.push({ resource: d.resource, name: String(store.doc.name) });
      continue;
    }
    const tops = actual.filter((doc) => resourceOf(doc.path) === d.resource && TOP_LEVEL_TYPES.has(doc.type));
    if (tops.length === 0) {
      actions.unsupported.push({ resource: d.resource, reason: 'not deleted: locales and project settings are kept' });
      continue;
    }
    for (const doc of tops) {
      if (desiredKeys.has(doc.key)) continue;
      const found = idOf.get(doc.key);
      if (!found || !canDelete(doc.type)) {
        actions.unsupported.push({ resource: d.resource, reason: `cannot find ${doc.key} in the environment to delete it` });
        continue;
      }
      deletes.push({ resource: d.resource, type: doc.type, id: found._id, name: found.name ?? d.resource });
    }
  }
  actions.deletes = deletes.sort((a, b) => DELETE_ORDER.indexOf(a.type) - DELETE_ORDER.indexOf(b.type) || a.resource.localeCompare(b.resource));
  return actions;
}
