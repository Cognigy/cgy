import { unzipSync, strFromU8 } from 'fflate';
import { CgyError, ExitCode } from '../errors.js';
import type { ApiClient } from './client.js';
import { isDeployRecordName } from './deploy-record.js';

/**
 * Package types the CLI manages (SPEC.md §14 scope for 1.0, ADR 0001). Other
 * exportable types exist in projects but are not pulled or deployed yet.
 */
export const MANAGED_TYPES = [
  'aiAgentV2',
  'aiAgentV2Persona',
  'aiAgentV2Skill',
  'aiAgentV2Tool',
  'aiAgentV2McpServer',
  'largeLanguageModel',
  'connection',
  'flow',
] as const;

export type ManagedType = (typeof MANAGED_TYPES)[number];

export interface GraphResource {
  _id: string;
  type: string;
  name?: string;
  referenceId?: string;
}

export interface ProjectInventory {
  managed: GraphResource[];
  /** Resources in the project the CLI does not manage yet, by type. */
  unmanaged: Record<string, number>;
}

interface ProjectGraph {
  resources?: Array<GraphResource & { id?: string; properties?: { name?: string } }>;
}

/** What the project contains, split into what the CLI manages and the rest. */
export async function projectInventory(api: ApiClient, projectId: string): Promise<ProjectInventory> {
  const graph = await api.get<Record<string, ProjectGraph>>('core', `/projects/${projectId}/graph`, { packages: false, dependencies: true });
  const resources = graph?.[projectId]?.resources ?? [];
  const managed: GraphResource[] = [];
  const unmanaged: Record<string, number> = {};
  for (const r of resources) {
    const id = String(r._id ?? r.id ?? '');
    if (!id || !r.type) continue;
    const name = r.name ?? r.properties?.name;
    if ((MANAGED_TYPES as readonly string[]).includes(r.type)) {
      managed.push({ _id: id, type: r.type, name, referenceId: r.referenceId });
    } else if (r.type === 'lexicon' && name !== undefined && isDeployRecordName(name)) {
      // The CLI's own deploy record: not a resource of the project's.
    } else {
      unmanaged[r.type] = (unmanaged[r.type] ?? 0) + 1;
    }
  }
  return { managed, unmanaged };
}

interface Task {
  _id: string;
  status: string;
  failReason?: string | null;
  data?: { packageId?: string } & Record<string, unknown>;
}

export interface WaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Polls a platform task until it finishes; failures and timeouts are errors. */
export async function waitForTask(api: ApiClient, taskId: string, options: WaitOptions = {}): Promise<Task> {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const pollMs = options.pollMs ?? 1500;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const started = Date.now();
  for (;;) {
    const task = await api.get<Task>('core', `/tasks/${taskId}`);
    if (task.status === 'done') return task;
    if (task.status === 'error' || task.status === 'cancelled' || task.status === 'cancelling') {
      throw new CgyError(`Platform task ${taskId} ${task.status}: ${task.failReason ?? 'no reason given'}`, ExitCode.Error, { code: 'task.failed', details: { taskId } });
    }
    if (Date.now() - started > timeoutMs) {
      throw new CgyError(`Platform task ${taskId} did not finish within ${Math.round(timeoutMs / 1000)} s`, ExitCode.Error, { code: 'task.timeout', details: { taskId } });
    }
    await sleep(pollMs);
  }
}

/** Package files: path inside the zip -> parsed JSON. */
export type PackageFiles = Record<string, unknown>;

export interface ExportOptions extends WaitOptions {
  name: string;
}

/**
 * Exports the given resources as a package, downloads and unpacks it, and
 * deletes the package from the platform again.
 */
export async function exportPackage(api: ApiClient, projectId: string, resourceIds: string[], options: ExportOptions): Promise<PackageFiles> {
  if (resourceIds.length === 0) return {};
  const created = await api.post<{ _id?: string; id?: string }>('core', '/packages', { projectId, name: options.name, resourceIds });
  const taskId = created?._id ?? created?.id;
  if (!taskId) throw new CgyError('Package export did not return a task', ExitCode.Error, { code: 'package.no_task' });
  const task = await waitForTask(api, taskId, options);
  const packageId = task.data?.packageId;
  if (!packageId) throw new CgyError(`Package export task ${taskId} finished without a package`, ExitCode.Error, { code: 'package.no_package' });

  try {
    const link = await api.post<{ downloadLink?: string }>('core', `/packages/${packageId}/downloadlink`);
    if (!link?.downloadLink) throw new CgyError('No download link for the exported package', ExitCode.Error, { code: 'package.no_link' });
    return unpack(await api.download(link.downloadLink));
  } finally {
    await deletePackageQuietly(api, packageId, options);
  }
}

/**
 * Deletes a package. The platform deletes asynchronously (a task); wait for it
 * briefly so a finished command leaves nothing behind. Best effort: a failed
 * clean-up never fails the command.
 */
export async function deletePackageQuietly(api: ApiClient, packageId: string, options: WaitOptions): Promise<void> {
  try {
    const result = await api.delete<{ _id?: string } | undefined>('core', `/packages/${packageId}`);
    if (result?._id) await waitForTask(api, result._id, { ...options, timeoutMs: 30_000 });
  } catch {
    // ignore: the package is only a transport artifact
  }
}

export function unpack(zip: Uint8Array): PackageFiles {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip);
  } catch (error) {
    throw new CgyError(`Downloaded package is not a valid zip: ${(error as Error).message}`, ExitCode.Error, { code: 'package.invalid' });
  }
  const files: PackageFiles = {};
  for (const [name, bytes] of Object.entries(entries)) {
    if (name.endsWith('/')) continue;
    const text = strFromU8(bytes);
    try {
      files[name] = JSON.parse(text);
    } catch {
      throw new CgyError(`Package file ${name} is not JSON`, ExitCode.Error, { code: 'package.invalid' });
    }
  }
  return files;
}

// --- import ------------------------------------------------------------------------

export interface GraphNode {
  _id: string;
  type: string;
  name?: string;
  referenceId?: string;
  isPrimary?: boolean;
  primary?: boolean;
}

interface Graph {
  resources?: Array<GraphNode & { id?: string; properties?: { name?: string; isPrimary?: boolean; primary?: boolean } }>;
}

function nodes(graph: Graph | undefined): GraphNode[] {
  return (graph?.resources ?? []).map((r) => ({
    _id: String(r._id ?? r.id ?? ''),
    type: r.type,
    name: r.name ?? r.properties?.name,
    referenceId: r.referenceId,
    isPrimary: r.isPrimary ?? r.properties?.isPrimary ?? r.primary ?? r.properties?.primary,
  }));
}

/** Uploads a package zip; returns the platform's package id once it is unpacked. */
export async function uploadPackage(api: ApiClient, projectId: string, zip: Uint8Array, fileName: string, options: WaitOptions = {}): Promise<string> {
  const form = new FormData();
  form.append('projectId', projectId);
  form.append('file', new Blob([zip], { type: 'application/zip' }), fileName);
  const response = await api.send('POST', '/new/v2.0/packages/upload', { body: form });
  const taskId = (response.data as { _id?: string; id?: string } | undefined)?._id ?? (response.data as { id?: string } | undefined)?.id;
  if (!taskId) throw new CgyError('Package upload did not return a task', ExitCode.Error, { code: 'package.no_task' });
  const task = await waitForTask(api, taskId, options);
  const packageId = task.data?.packageId;
  if (!packageId) throw new CgyError(`Package upload task ${taskId} finished without a package`, ExitCode.Error, { code: 'package.no_package' });
  return packageId;
}

/** The resources of an uploaded package and of the project, as the import dialog sees them. */
export async function importGraph(api: ApiClient, projectId: string, packageId: string): Promise<{ package: GraphNode[]; project: GraphNode[] }> {
  const graph = await api.get<Record<string, Graph>>('core', `/projects/${projectId}/graph`, { packages: true });
  return { package: nodes(graph?.[packageId]), project: nodes(graph?.[projectId]) };
}

export interface MergeSelection {
  _id: string;
  identityConflictStrategy: 'replace' | 're-identify';
}

export interface LocaleMapping {
  packageLocaleId: string;
  agentLocaleId: string;
}

export async function mergePackage(api: ApiClient, packageId: string, selections: MergeSelection[], localeMapping: LocaleMapping[], options: WaitOptions = {}): Promise<void> {
  const response = await api.post<{ _id?: string; id?: string }>('core', `/packages/${packageId}/merge`, {
    resourceIds: selections.map((s) => s._id),
    strategies: selections.map((s) => ({ _id: s._id, autoRename: true, identityConflictStrategy: s.identityConflictStrategy })),
    localeMapping,
  });
  const taskId = response?._id ?? response?.id;
  if (!taskId) throw new CgyError('Package import did not return a task', ExitCode.Error, { code: 'package.no_task' });
  await waitForTask(api, taskId, options);
}


