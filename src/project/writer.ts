import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { CgyError } from '../errors.js';
import { serialize, type FileSet } from './files.js';

export interface WriteSummary {
  added: string[];
  changed: string[];
  deleted: string[];
  unchanged: number;
}

/** All files under the given root folders, as project-relative paths with "/" separators. */
export function listFiles(root: string, folders: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full).split(sep).join('/'));
    }
  };
  for (const f of folders) walk(join(root, f));
  return out.sort();
}

/**
 * Whether a project-relative path stays inside one of the managed folders: no
 * absolute path, no `.`/`..` or empty segment, no backslash. File names come
 * from names in Cognigy, so this is checked before anything is written.
 */
export function insideManagedRoots(path: string, managedRoots: string[]): boolean {
  if (path.includes('\\') || path.includes('\0') || posix.isAbsolute(path)) return false;
  if (path.split('/').some((part) => part === '' || part === '.' || part === '..')) return false;
  return managedRoots.some((root) => path.startsWith(`${root}/`));
}

/**
 * Makes the managed folders contain exactly `files`: writes new and changed
 * files, deletes the rest (except .gitkeep), removes emptied folders.
 * With `dryRun` nothing is touched.
 */
export function writeFileSet(root: string, files: FileSet, managedRoots: string[], dryRun = false): WriteSummary {
  const summary: WriteSummary = { added: [], changed: [], deleted: [], unchanged: 0 };
  const outside = [...files.keys()].filter((path) => !insideManagedRoots(path, managedRoots));
  if (outside.length > 0) {
    throw new CgyError(`A name in Cognigy would write a file outside the resource folders: ${outside.join(', ')}`, undefined, {
      code: 'pull.unsafe_path',
      hint: 'Nothing was written. Rename the resource in Cognigy, and report the name as a bug in cgy.',
      details: { paths: outside },
    });
  }
  const desired = new Map([...files].map(([path, content]) => [path, serialize(content)]));

  for (const [path, text] of [...desired].sort(([a], [b]) => a.localeCompare(b))) {
    const full = join(root, path);
    if (!existsSync(full)) {
      summary.added.push(path);
    } else if (readFileSync(full, 'utf8') !== text) {
      summary.changed.push(path);
    } else {
      summary.unchanged++;
      continue;
    }
    if (!dryRun) {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
  }

  for (const path of listFiles(root, managedRoots)) {
    if (desired.has(path) || path.endsWith('/.gitkeep') || path === '.gitkeep') continue;
    summary.deleted.push(path);
    if (!dryRun) unlinkSync(join(root, path));
  }

  if (!dryRun) {
    for (const folder of managedRoots) removeEmptyDirs(join(root, folder), true);
  }
  return summary;
}

function removeEmptyDirs(dir: string, keep: boolean): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
  for (const name of readdirSync(dir)) removeEmptyDirs(join(dir, name), false);
  if (!keep && readdirSync(dir).length === 0) rmdirSync(dir);
}
