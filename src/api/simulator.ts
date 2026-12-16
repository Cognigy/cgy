import type { ApiClient } from './client.js';

/**
 * The Simulator (`{api}/testing`). Shapes as the API takes them, which differ
 * from its documentation (docs/reference/cognigy-api-notes.md):
 * POST bodies carry `projectReference`, paths take `id`s, and runs against an
 * AI Agent need `runConfig.targetType: "agent"` with `agentReferenceId`.
 */

type Obj = Record<string, unknown>;

export interface SimulatorScenario {
  id: string;
  name: string;
}

export async function listScenarios(api: ApiClient, projectId: string): Promise<SimulatorScenario[]> {
  const out: SimulatorScenario[] = [];
  for (let skip = 0; ; skip += 100) {
    const page = await api.get<{ data?: Array<{ id?: string; _id?: string; name: string }> }>('testing', '/simulations', { projectId, limit: 100, skip });
    const items = page.data ?? [];
    for (const s of items) out.push({ id: String(s.id ?? s._id), name: String(s.name) });
    if (items.length < 100) return out;
  }
}

export async function createScenario(api: ApiClient, projectId: string, name: string, definition: Obj): Promise<SimulatorScenario> {
  const s = await api.post<{ id?: string; _id?: string; name: string }>('testing', '/simulations', { projectReference: projectId, name, ...definition });
  return { id: String(s.id ?? s._id), name: s.name };
}

export async function deleteScenario(api: ApiClient, projectId: string, id: string): Promise<void> {
  await api.delete('testing', `/simulations/${id}`, { projectId });
}

export interface RunConfig {
  agentReferenceId: string;
  /** The project's id, or a snapshot's. */
  entrypoint: string;
  largeLanguageModelReferenceId: string;
  localeReferenceId: string;
}

export async function scheduleRuns(api: ApiClient, projectId: string, scenarioId: string, name: string, runs: number, config: RunConfig): Promise<string> {
  const batch = await api.post<{ id?: string; _id?: string }>('testing', `/simulations/${scenarioId}/schedule`, {
    projectReference: projectId,
    name,
    numberOfExecutions: runs,
    runConfig: { targetType: 'agent', ...config },
  });
  return String(batch.id ?? batch._id);
}

export interface Batch {
  status: string;
  runResults?: { succeeded: number; failed: number };
}

export async function readBatch(api: ApiClient, projectId: string, scenarioId: string, batchId: string): Promise<Batch> {
  const b = await api.get<{ status: string; batchMetrics?: { runResults?: { succeeded: number; failed: number } } }>('testing', `/simulations/${scenarioId}/batches/${batchId}`, { projectId });
  return { status: String(b.status), runResults: b.batchMetrics?.runResults };
}

/** Batch statuses after which nothing changes. */
export const FINISHED = new Set(['COMPLETED', 'FAILED', 'STOPPED', 'CANCELLED', 'EXPIRED']);

export interface Run {
  sequence: number;
  success: boolean;
  summary?: string;
  criteria: Array<{ name: string; achieved: boolean; reason: string }>;
  turns: number;
}

export async function readRuns(api: ApiClient, projectId: string, scenarioId: string, batchId: string): Promise<Run[]> {
  // The testing API pages with skip, like listScenarios.
  const all: Obj[] = [];
  for (let skip = 0; ; skip += 100) {
    const page = await api.get<{ data?: Obj[] }>('testing', `/simulations/${scenarioId}/batches/${batchId}/runs`, { projectId, limit: 100, skip });
    all.push(...(page.data ?? []));
    if ((page.data ?? []).length < 100) break;
  }
  return all
    .map((r) => {
      const metrics = (r.metrics ?? {}) as { success?: boolean; summary?: string; results?: Array<{ criterion?: { params?: { name?: string } }; achieved?: boolean; reason?: string }> };
      return {
        sequence: Number(r.sequence ?? 0),
        success: metrics.success === true,
        ...(metrics.summary ? { summary: metrics.summary } : {}),
        criteria: (metrics.results ?? []).map((c) => ({ name: String(c.criterion?.params?.name ?? ''), achieved: c.achieved === true, reason: String(c.reason ?? '') })),
        turns: Number(r.totalTurns ?? 0),
      };
    })
    .sort((a, b) => a.sequence - b.sequence);
}
