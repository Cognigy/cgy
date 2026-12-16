import { setTimeout as delay } from 'node:timers/promises';
import { CgyError, ExitCode } from '../errors.js';
import type { ApiClient } from './client.js';
import { listAll } from './list.js';

/** Knowledge AI through the REST API. */

export interface KnowledgeStoreSummary {
  _id: string;
  name: string;
  referenceId: string;
  description?: string;
  language?: string;
}

/** Every knowledge store of the project (name and ids). */
export async function readKnowledgeStores(api: ApiClient, projectId: string): Promise<KnowledgeStoreSummary[]> {
  const out: KnowledgeStoreSummary[] = [];
  let next: string | undefined;
  do {
    const page = await api.get<{ items?: KnowledgeStoreSummary[]; nextCursor?: string | null }>('core', '/knowledgestores', { projectId, limit: 100, ...(next ? { next } : {}) });
    for (const s of page.items ?? []) {
      out.push({
        _id: String(s._id),
        name: String(s.name),
        referenceId: String(s.referenceId),
        ...(typeof s.description === 'string' ? { description: s.description } : {}),
        ...(typeof s.language === 'string' ? { language: s.language } : {}),
      });
    }
    next = page.nextCursor ?? undefined;
  } while (next);
  return out;
}

export interface KnowledgeSourceSummary {
  _id: string;
  name: string;
  type: string;
  status: string;
  chunkCount: number;
  description?: string;
  tags?: string[];
  failReason?: string;
}

export async function readKnowledgeSources(api: ApiClient, storeId: string): Promise<KnowledgeSourceSummary[]> {
  const out: KnowledgeSourceSummary[] = [];
  let next: string | undefined;
  do {
    const page = await api.get<{ items?: KnowledgeSourceSummary[]; nextCursor?: string | null }>('core', `/knowledgestores/${storeId}/sources`, { limit: 100, ...(next ? { next } : {}) });
    for (const s of page.items ?? []) {
      const meta = (s as { metaData?: { tags?: unknown; failReason?: unknown } }).metaData;
      out.push({
        _id: String(s._id),
        name: String(s.name),
        type: String(s.type),
        status: String(s.status),
        chunkCount: Number(s.chunkCount ?? 0),
        ...(typeof s.description === 'string' && s.description ? { description: s.description } : {}),
        ...(Array.isArray(meta?.tags) && meta.tags.length > 0 ? { tags: meta.tags.map(String) } : {}),
        ...(meta?.failReason ? { failReason: String(meta.failReason) } : {}),
      });
    }
    next = page.nextCursor ?? undefined;
  } while (next);
  return out;
}

export async function deleteKnowledgeStore(api: ApiClient, storeId: string): Promise<void> {
  await api.delete('core', `/knowledgestores/${storeId}`);
}

/** The model type (e.g. text-embedding-3-small) of the project's Knowledge Search model, if one is set. */
export async function knowledgeSearchModel(api: ApiClient, projectId: string): Promise<{ referenceId: string; modelType: string } | undefined> {
  const settings = await api.get<{ generativeAISettings?: { useCasesSettings?: { knowledgeSearch?: { largeLanguageModelId?: string | null } } } }>('core', `/projects/${projectId}/settings`);
  const ref = settings.generativeAISettings?.useCasesSettings?.knowledgeSearch?.largeLanguageModelId;
  if (!ref) return undefined;
  const llms = await listAll<{ referenceId: string; modelType: string }>(api, 'core', '/largelanguagemodels', { projectId });
  const llm = llms.find((l) => l.referenceId === ref);
  return llm ? { referenceId: ref, modelType: llm.modelType } : undefined;
}

export interface KnowledgeChunk {
  order: number;
  text: string;
  data?: Record<string, unknown>;
  disabled?: boolean;
}

/** A source's chunks, in order. */
export async function readKnowledgeChunks(api: ApiClient, storeId: string, sourceId: string): Promise<KnowledgeChunk[]> {
  const out: KnowledgeChunk[] = [];
  let next: string | undefined;
  do {
    const page = await api.get<{ items?: KnowledgeChunk[]; nextCursor?: string | null }>('core', `/knowledgestores/${storeId}/sources/${sourceId}/chunks`, { limit: 100, ...(next ? { next } : {}) });
    for (const c of page.items ?? []) {
      out.push({ order: Number(c.order ?? 0), text: String(c.text ?? ''), ...(c.data && Object.keys(c.data).length > 0 ? { data: c.data } : {}), ...(c.disabled ? { disabled: true } : {}) });
    }
    next = page.nextCursor ?? undefined;
  } while (next);
  return out.sort((a, b) => a.order - b.order);
}

/** Needs the project's Knowledge Search model (spike K6). */
export async function createKnowledgeStore(api: ApiClient, projectId: string, store: { name: string; description?: string; language?: string }): Promise<KnowledgeStoreSummary> {
  const s = await api.post<KnowledgeStoreSummary>('core', '/knowledgestores', { projectId, name: store.name, description: store.description ?? '', ...(store.language ? { language: store.language } : {}) });
  return { _id: String(s._id), name: String(s.name), referenceId: String(s.referenceId) };
}

export async function updateKnowledgeStore(api: ApiClient, storeId: string, fields: { description?: string; language?: string }): Promise<void> {
  await api.patch('core', `/knowledgestores/${storeId}`, fields);
}

export async function deleteKnowledgeSource(api: ApiClient, storeId: string, sourceId: string): Promise<void> {
  await api.delete('core', `/knowledgestores/${storeId}/sources/${sourceId}`);
}

/**
 * Uploads CTXT as a new source and waits until the platform has chunked and
 * embedded it. The upload must be `application/octet-stream` (spike C1); the
 * source is named after the file (C2), so it is renamed to `name` after.
 */
export async function uploadCtxtSource(
  api: ApiClient,
  storeId: string,
  source: { name: string; description?: string; ctxt: string; fileName: string },
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<KnowledgeSourceSummary> {
  const before = new Set((await readKnowledgeSources(api, storeId)).map((s) => s._id));
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(source.ctxt, 'utf8')], { type: 'application/octet-stream' }), source.fileName);
  await api.send('POST', `/new/v2.0/knowledgestores/${storeId}/sources/upload`, { body: form });
  const deadline = Date.now() + (options.timeoutMs ?? 300_000);
  for (;;) {
    const added = (await readKnowledgeSources(api, storeId)).find((s) => !before.has(s._id));
    if (added && !['ingesting', 'queued', 'pending'].includes(added.status)) {
      if (added.status !== 'ready') {
        throw new CgyError(`Knowledge source '${source.name}' failed to ingest (${added.status}${added.failReason ? `: ${added.failReason}` : ''})`, ExitCode.Error, { code: 'knowledge.ingest_failed' });
      }
      await api.patch('core', `/knowledgestores/${storeId}/sources/${added._id}`, { name: source.name, ...(source.description ? { description: source.description } : {}) });
      return { ...added, name: source.name };
    }
    if (Date.now() > deadline) throw new CgyError(`Knowledge source '${source.name}' is still ingesting`, ExitCode.Error, { code: 'knowledge.ingest_timeout' });
    await delay(options.pollMs ?? 2000);
  }
}
