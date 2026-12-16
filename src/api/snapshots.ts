import { CgyError, ExitCode } from '../errors.js';
import type { ApiClient } from './client.js';
import { waitForTask, type WaitOptions } from './packages.js';

/** Project snapshots: the release artifacts endpoints serve (ADR 0001 S1, S2, F2). */

export interface Snapshot {
  _id: string;
  name: string;
  description: string;
  createdAt: number;
}

export async function listSnapshots(api: ApiClient, projectId: string): Promise<Snapshot[]> {
  const out: Snapshot[] = [];
  let next: string | undefined;
  do {
    const page = await api.get<{ items?: Snapshot[]; nextCursor?: string | null }>('core', '/snapshots', { projectId, limit: 100, ...(next ? { next } : {}) });
    for (const s of page.items ?? []) out.push({ _id: String(s._id), name: String(s.name), description: String(s.description ?? ''), createdAt: Number(s.createdAt ?? 0) });
    next = page.nextCursor ?? undefined;
  } while (next);
  return out;
}

/** The platform refuses more snapshots than the project allows (the number differs per installation). */
export class SnapshotLimitError extends CgyError {
  constructor(message: string) {
    super(message, ExitCode.Error, { code: 'release.snapshot_limit' });
  }
}

/**
 * Creates a snapshot and returns it. The finished task does not carry the
 * snapshot's id, so it is found by its name, which must be unique.
 */
export async function createSnapshot(api: ApiClient, projectId: string, name: string, description: string, options: WaitOptions = {}): Promise<Snapshot> {
  const task = await api.post<{ _id?: string; id?: string }>('core', '/snapshots', { projectId, name, description });
  const taskId = task?._id ?? task?.id;
  if (!taskId) throw new CgyError('Snapshot creation did not return a task', ExitCode.Error, { code: 'snapshot.no_task' });
  try {
    await waitForTask(api, taskId, options);
  } catch (error) {
    if (/limit of allowed snapshots/i.test((error as Error).message)) throw new SnapshotLimitError((error as Error).message);
    throw error;
  }
  const created = (await listSnapshots(api, projectId)).filter((s) => s.name === name);
  if (created.length !== 1) throw new CgyError(`Snapshot '${name}' not found after creating it`, ExitCode.Error, { code: 'snapshot.not_found' });
  return created[0] as Snapshot;
}

export async function deleteSnapshot(api: ApiClient, snapshotId: string, options: WaitOptions = {}): Promise<void> {
  const task = await api.delete<{ _id?: string; id?: string }>('core', `/snapshots/${snapshotId}`);
  const taskId = task?._id ?? task?.id;
  if (taskId) await waitForTask(api, taskId, options);
}

/** The snapshot as a file (a `csnap` archive the platform encrypts): packaged first, then downloaded. */
export async function downloadSnapshot(api: ApiClient, snapshotId: string, options: WaitOptions = {}): Promise<Buffer> {
  const task = await api.post<{ _id?: string; id?: string }>('core', `/snapshots/${snapshotId}/package`, {});
  const taskId = task?._id ?? task?.id;
  if (taskId) await waitForTask(api, taskId, options);
  const link = await api.post<{ downloadLink?: string }>('core', `/snapshots/${snapshotId}/downloadlink`, {});
  if (!link?.downloadLink) throw new CgyError(`No download link for snapshot ${snapshotId}`, ExitCode.Error, { code: 'snapshot.no_link' });
  return api.download(link.downloadLink);
}

/**
 * Uploads a snapshot file into a project and returns the new snapshot. It
 * keeps the name and description it was created with (the upload takes no
 * others, and snapshots cannot be renamed); it is found as the one snapshot
 * that was not there before.
 */
export async function uploadSnapshot(api: ApiClient, projectId: string, file: Uint8Array, fileName: string, options: WaitOptions = {}): Promise<Snapshot> {
  const before = new Set((await listSnapshots(api, projectId)).map((s) => s._id));
  const form = new FormData();
  form.append('projectId', projectId);
  form.append('file', new Blob([file], { type: 'application/octet-stream' }), fileName);
  const response = await api.send('POST', '/new/v2.0/snapshots/upload', { body: form });
  const taskId = (response.data as { _id?: string; id?: string } | undefined)?._id ?? (response.data as { id?: string } | undefined)?.id;
  if (!taskId) throw new CgyError('Snapshot upload did not return a task', ExitCode.Error, { code: 'snapshot.no_task' });
  try {
    await waitForTask(api, taskId, options);
  } catch (error) {
    if (/limit of allowed snapshots/i.test((error as Error).message)) throw new SnapshotLimitError((error as Error).message);
    throw error;
  }
  const added = (await listSnapshots(api, projectId)).filter((s) => !before.has(s._id));
  if (added.length !== 1) throw new CgyError(`The uploaded snapshot ${fileName} was not found in the project`, ExitCode.Error, { code: 'snapshot.not_found' });
  return added[0] as Snapshot;
}
