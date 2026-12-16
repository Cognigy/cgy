import type { ApiClient } from './client.js';

/**
 * The deploy record (SPEC.md R14, §9): the commit last applied to an
 * environment, kept in the environment itself, so every clone and every
 * pipeline reads the same value. A project has no free-text field of its own,
 * so the record is a lexicon without entries, one per environment name (two
 * environments can use one project): its name says what it is, its
 * description holds the commit. The CLI does not manage lexicons (SPEC.md §4),
 * and an empty lexicon that no Flow uses does nothing.
 */

export interface DeployRecord {
  /** The lexicon's id. */
  id: string;
  /** The commit last applied; undefined when what was applied is not a commit (uncommitted changes). */
  commit?: string;
}

const DESCRIPTION = /^cgy deploy: env=(\S+) commit=([0-9a-f]{40}|none)\b/;
const NOTE = "Written by 'cgy apply': the commit last deployed here. Do not edit or delete.";

export function deployRecordName(environment: string): string {
  return `cgy deployed ${environment}`;
}

/** Lexicons that are deploy records, by name (environment names: SPEC.md §5). */
export function isDeployRecordName(name: string): boolean {
  return /^cgy deployed [a-z][a-z0-9-]*$/.test(name);
}

export function deployRecordDescription(environment: string, commit: string | undefined): string {
  return `cgy deploy: env=${environment} commit=${commit ?? 'none'}. ${NOTE}`;
}

/** The environment's record, if it has one that this version can read. */
export async function readDeployRecord(api: ApiClient, projectId: string, environment: string): Promise<DeployRecord | undefined> {
  const lexicon = await findLexicon(api, projectId, deployRecordName(environment));
  const m = lexicon && DESCRIPTION.exec(String(lexicon.description ?? ''));
  // The name is ours but the description is not: no record, and the next apply writes over it.
  if (!lexicon || !m || m[1] !== environment) return undefined;
  return { id: String(lexicon._id), commit: m[2] === 'none' ? undefined : m[2] };
}

/**
 * Creates or updates the environment's record. `commit` undefined: what was
 * applied is not a commit. `id`: the record's lexicon when it was read before
 * (`readDeployRecord`); without it the lexicon is looked up by name.
 */
export async function writeDeployRecord(api: ApiClient, projectId: string, environment: string, commit: string | undefined, id?: string): Promise<void> {
  const name = deployRecordName(environment);
  const description = deployRecordDescription(environment, commit);
  const lexiconId = id ?? (await findLexicon(api, projectId, name))?._id;
  // The name goes along: PATCH /lexicons/{id} with only a description fails with 500.
  if (lexiconId) await api.cognigy.updateLexicon({ lexiconId: String(lexiconId), name, description });
  else await api.cognigy.createLexicon({ projectId, name, description });
}

/** The project's lexicon of that name. The list has pages (`nextCursor`). */
async function findLexicon(api: ApiClient, projectId: string, name: string): Promise<{ _id: unknown; description?: string } | undefined> {
  let next: string | undefined;
  do {
    const page = await api.cognigy.indexLexicons({ projectId, limit: 100, ...(next ? { next } : {}) });
    const found = (page.items ?? []).find((l) => l.name === name);
    if (found) return found;
    next = page.nextCursor || undefined;
  } while (next);
  return undefined;
}
