import type { ApiClient } from './client.js';

/** Project settings (GET/PATCH /projects/{id}/settings). Not part of packages. */

export async function readProjectSettings(api: ApiClient, projectId: string): Promise<Record<string, unknown>> {
  return api.get<Record<string, unknown>>('core', `/projects/${projectId}/settings`);
}

export async function updateProjectSettings(api: ApiClient, projectId: string, patch: Record<string, unknown>): Promise<void> {
  await api.patch('core', `/projects/${projectId}/settings`, patch);
}
