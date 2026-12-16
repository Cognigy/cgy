import type { ChangeAuthor } from './normalize.js';

/**
 * `cgy pull` attributes the environment's changes to the people who made them
 * (SPEC.md §9): the changed files are grouped by who changed their resource
 * last in Cognigy, and each group becomes a commit with that person as its
 * author. Pure: no I/O.
 */

export interface AuthorGroup {
  /** The Cognigy user; none for changes no one can be named for (deletes, platform changes). */
  userId?: string;
  /** The latest change in the group (Unix seconds). */
  at?: number;
  /** Changed, added and deleted files. */
  paths: string[];
}

/**
 * Groups the files that differ between `base` and `next` by author. Groups
 * are ordered by their latest change, oldest first; the unattributed group
 * (deleted files, files of resources with no named author) comes last.
 */
export function groupByAuthor(base: Map<string, string>, next: Map<string, string>, owners: Map<string, string>, authors: Map<string, ChangeAuthor>): AuthorGroup[] {
  const changed = [...next].filter(([p, text]) => base.get(p) !== text).map(([p]) => p);
  const deleted = [...base.keys()].filter((p) => !next.has(p) && !p.endsWith('.gitkeep'));
  const groups = new Map<string, AuthorGroup>();
  const nobody: AuthorGroup = { paths: [...deleted] };
  for (const p of changed) {
    const owner = owners.get(p);
    const author = owner !== undefined ? authors.get(owner) : undefined;
    if (!author) {
      nobody.paths.push(p);
      continue;
    }
    const g = groups.get(author.userId) ?? { userId: author.userId, paths: [] };
    g.paths.push(p);
    if (author.at && (!g.at || author.at > g.at)) g.at = author.at;
    groups.set(author.userId, g);
  }
  const named = [...groups.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || String(a.userId).localeCompare(String(b.userId)));
  for (const g of [...named, nobody]) g.paths.sort();
  return nobody.paths.length > 0 ? [...named, nobody] : named;
}

/** `base` with the files of `paths` taken from `next` (deleted where `next` has none). */
export function applyPaths(base: Map<string, string>, next: Map<string, string>, paths: string[]): Map<string, string> {
  const out = new Map(base);
  for (const p of paths) {
    const text = next.get(p);
    if (text === undefined) out.delete(p);
    else out.set(p, text);
  }
  return out;
}
