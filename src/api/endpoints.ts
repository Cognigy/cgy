import type { ApiClient } from './client.js';
import { listAll } from './list.js';

/** Endpoints through the REST API: they cannot be deployed by package (ADR 0001 P11). */

type Obj = Record<string, unknown>;

export interface EndpointSummary {
  _id: string;
  name: string;
}

/** Every endpoint of the project, in full (the list returns only a summary). */
export async function readEndpoints(api: ApiClient, projectId: string): Promise<Obj[]> {
  const list = await listAll<EndpointSummary>(api, 'core', '/endpoints', { projectId });
  const out: Obj[] = [];
  for (const e of list) out.push(await readEndpoint(api, e._id));
  return out;
}

export async function readEndpoint(api: ApiClient, id: string): Promise<Obj> {
  return api.get<Obj>('core', `/endpoints/${id}`);
}

export async function createEndpoint(api: ApiClient, projectId: string, body: Obj): Promise<Obj> {
  return api.post<Obj>('core', '/endpoints', { ...body, projectId });
}

export async function updateEndpoint(api: ApiClient, id: string, body: Obj): Promise<void> {
  await api.patch('core', `/endpoints/${id}`, body);
}

export async function deleteEndpoint(api: ApiClient, id: string): Promise<void> {
  await api.delete('core', `/endpoints/${id}`);
}

/** The project's locales: referenceId and name. */
export async function readLocales(api: ApiClient, projectId: string): Promise<Array<{ referenceId: string; name: string }>> {
  return listAll<{ referenceId: string; name: string }>(api, 'core', '/locales', { projectId });
}

/** Creates a locale in the project (it gets its own referenceId; resources refer to locales by name). */
export async function createLocale(api: ApiClient, projectId: string, locale: { name: string; nluLanguage: string }): Promise<void> {
  await api.post('core', '/locales', { projectId, name: locale.name, nluLanguage: locale.nluLanguage });
}
