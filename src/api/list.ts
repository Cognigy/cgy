import type { ApiClient } from './client.js';

type Service = Parameters<ApiClient['get']>[0];
type Query = Parameters<ApiClient['get']>[2];

/**
 * Every item of a list in the core API, across all its pages. The lists
 * answer `{ items, nextCursor }` and take the cursor back as `next`; a single
 * request returns at most `limit` items, so one request is not the whole list
 * in a large project.
 */
export async function listAll<T>(api: ApiClient, service: Service, path: string, query: Query = {}): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined;
  do {
    const page = await api.get<{ items?: T[]; nextCursor?: string | null }>(service, path, { ...query, limit: 100, ...(next ? { next } : {}) });
    out.push(...(page.items ?? []));
    next = page.nextCursor ?? undefined;
  } while (next);
  return out;
}
