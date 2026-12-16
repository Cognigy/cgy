import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ApiClient } from '../api/client.js';
import { CgyError, ConfigError, ExitCode } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment, type ProjectConfig } from '../project/config.js';
import { MANAGED_ROOTS, renderFilesWithOwners, serialize, type FileSet } from '../project/files.js';
import { readUser, type CognigyUser } from '../api/users.js';
import { applyPaths, groupByAuthor } from '../project/authors.js';
import { deployedState, type DeployedState } from '../project/deployed.js';
import { canCommit, changedFiles, commitOnTop, filesAtCommit, gitState, isAncestor, mergeCommit, uncommittedPaths, type CommitAuthor, type DeployedCommit } from '../project/git.js';
import { leftoverIds, type ChangeAuthor } from '../project/normalize.js';
import { environmentFiles, readEnvironment } from '../project/state.js';
import { settleDeployed } from '../project/drift.js';
import { writeFileSet, type WriteSummary } from '../project/writer.js';
import { findProject } from './status.js';
import { countResources } from '../project/plan.js';

interface PullOptions {
  force: boolean;
  dryRun: boolean;
}

export interface PullResult extends WriteSummary {
  environment: string;
  project: { id: string; name: string };
  resources: number;
  /** Resource types in the project the CLI does not manage yet, with counts. */
  notManaged: Record<string, number>;
  /** Overridden fields that kept the value already in the files. */
  preservedOverrides: string[];
  dryRun: boolean;
  /**
   * How the files were updated (SPEC.md §9): `merge` merged the environment's
   * changes since the deployed commit into the branch; `write` wrote the
   * environment's state over the files (no deployed commit, --force, --dry-run);
   * `commit` committed it on top of HEAD (no deployed commit, but a branch with
   * commits and pull.authors).
   */
  mode: 'merge' | 'commit' | 'write';
  merge?: {
    /** The deployed commit the environment's changes are based on. */
    base: string;
    /** The commit with the environment's state, merged into the branch; none when nothing changed since the deploy. */
    commit?: string;
    /** The deployed commit is already in the branch; otherwise the merge also brings in its history. */
    baseInBranch: boolean;
    /** The branch already has the environment's changes (an earlier pull): nothing was committed. */
    alreadyMerged?: boolean;
  };
  /**
   * Who made the merged changes in Cognigy (pull.authors): one commit each,
   * in this order. A person who could not be looked up keeps their user id.
   */
  authors?: PullAuthor[];
}

export interface PullAuthor {
  name: string;
  email?: string;
  userId?: string;
  /** Name and email were read from Cognigy (false: the user id stands in). */
  resolved?: boolean;
  files: string[];
}

interface Attribution {
  /** File path -> stable key of the resource it comes from. */
  owners: Map<string, string>;
  /** Stable key -> who changed it last in Cognigy. */
  authors: Map<string, ChangeAuthor>;
  people: (userId: string) => Promise<CommitAuthor & { resolved: boolean }>;
}

/** Looks users up once each; when that is not allowed, the user id stands in (never a made-up person). */
function people(api: ApiClient, warn: (m: string) => void, debug: (m: string) => void): Attribution['people'] {
  const known = new Map<string, CommitAuthor & { resolved: boolean }>();
  let warned = false;
  return async (userId) => {
    const hit = known.get(userId);
    if (hit) return hit;
    let user: CognigyUser | undefined;
    try {
      user = await readUser(api, userId);
    } catch (error) {
      debug(`cannot read user ${userId}: ${(error as Error).message}`);
    }
    if (!user && !warned) {
      warned = true;
      warn(`cannot read the names of Cognigy users with this API key: commits name them by user id (set pull.authors: false to commit as yourself)`);
    }
    const who = user ? { ...user, resolved: true } : { name: `Cognigy user ${userId}`, email: `${userId}@users.cognigy.invalid`, resolved: false };
    known.set(userId, who);
    return who;
  };
}

export const pullCommand: CommandRegistrar = (program, context) => {
  program
    .command('pull')
    .description("Write the environment's resources into the project files")
    .option('--force', 'write the environment over the files, even over uncommitted changes, instead of merging', false)
    .option('--dry-run', 'show what would change without writing', false)
    .action(async (opts: PullOptions) => {
      const { output, options, cwd, env } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const environment = resolveEnvironment(selectEnvironment(config, options.env), env);

      if (!opts.force && !opts.dryRun) {
        const dirty = await uncommittedPaths(config.root, MANAGED_ROOTS);
        if (dirty.length > 0) {
          throw new ConfigError(`Uncommitted changes in the resource folders would be overwritten:\n${dirty.slice(0, 10).map((p) => `  ${p}`).join('\n')}${dirty.length > 10 ? `\n  … and ${dirty.length - 10} more` : ''}`, {
            code: 'pull.dirty',
            hint: 'Commit or stash them first, or pass --force.',
            details: { paths: dirty },
          });
        }
      }

      const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
      const project = await findProject(api, environment.projectRef);
      output.info(`Pulling '${project.name}' from '${environment.name}' …`);

      // The base of the merge: the commit last applied, from the environment's deploy record (or this clone's tag when it has none).
      // Read before the export: a deploy that ends in between must not give the state before it with the commit after it,
      // or the merge would take the deploy back on the branch.
      const readDeployed = () => deployedState(api, project._id, config.root, environment.name, { debug: (m) => output.debug(m) });
      const exportEnvironment = () => readEnvironment(api, project._id, `pull-${environment.name}`, config.knowledge);
      let deployed = opts.force || opts.dryRun ? undefined : await readDeployed();
      let exported = await exportEnvironment();
      if (deployed) {
        let now = await readDeployed();
        if (!sameRecord(deployed, now)) {
          output.info(`'${environment.name}' was deployed to during the pull: reading it again …`);
          deployed = now;
          exported = await exportEnvironment();
          now = await readDeployed();
          if (!sameRecord(deployed, now)) {
            throw new CgyError(`'${environment.name}' is being deployed to: its deployed commit changed twice during the pull. Nothing was written.`, ExitCode.Error, {
              code: 'pull.deploy_in_progress',
              hint: 'Pull again when the deploys are done.',
            });
          }
        }
      }
      const { docs, notManaged, ambiguousStores, authors, inexactChunks, missingStores } = exported;
      for (const name of missingStores) output.warn(`knowledge store '${name}' (knowledge.stores in cognigy.yaml) does not exist in '${environment.name}'`);
      if (inexactChunks.length > 0) {
        output.warn(`${inexactChunks.length} knowledge chunk${inexactChunks.length === 1 ? '' : 's'} cannot be kept exactly as CTXT and will change on the first deploy from git:\n${inexactChunks.map((c) => `  - ${c}`).join('\n')}`);
      }
      for (const name of ambiguousStores) {
        output.warn(`knowledge store name '${name}' is used more than once: references to these stores keep their referenceId and only work in this environment`);
      }
      for (const id of leftoverIds(docs)) output.warn(`unmapped internal id at ${id}`);

      const { files, owners } = renderFilesWithOwners(docs);
      // The commit the environment is: the record's, or a newer one of this clone's tag whose changes it has
      // (a deploy that moved only the tag). Merging from the record's older commit would take the deploys since
      // for changes made in Cognigy, and undo what the branch changed in them.
      const settled = deployed ? await settleDeployed(config, environment.name, env, deployed, environmentFiles(docs)) : undefined;
      if (settled?.recorded && settled.base?.source === 'tag') {
        output.info(`The deploy record of '${environment.name}' names ${settled.recorded.commit.slice(0, 7)}; the environment has the changes of ${settled.base.commit.slice(0, 7)}, this clone's ${settled.base.tag} tag: merging from that.`);
      }
      let base = settled?.base;
      // The environment names a commit this clone does not have: writing without a merge would put the environment's
      // state over what git changed since. A repository without commits has nothing to lose: that is a first pull.
      if (deployed && !base && deployed.record?.commit && (await gitState(config.root)).head) {
        const recorded = deployed.record.commit.slice(0, 7);
        if (!deployed.earlierTag) {
          throw new ConfigError(`Cannot merge: ${deployed.reason ?? 'the deployed commit cannot be read'}.`, {
            code: 'pull.base_missing',
            hint: `Fetch the commit and pull again. If no remote has it (it was deployed without a push, or its branch was deleted after a squash merge), no fetch brings it back: apply a commit that is pushed (cgy apply --env ${environment.name} --yes) and pull then, or run 'cgy pull --force' on a separate branch to write the files without merging.`,
            details: { deployed: deployed.record.commit },
          });
        }
        // The last deploy this clone knows: a merge from it keeps the branch's changes, a refusal would leave only --force.
        base = deployed.earlierTag;
        output.warn(
          `The commit deployed to '${environment.name}' (${recorded}, recorded in the environment) is not in this clone. Merging from the last deploy this clone knows, ${base.commit.slice(0, 7)} (${base.tag}): the merge takes what was deployed since for changes made in Cognigy, so where this branch changed or reverted any of it since, the merge can take that back. Check the merge commit. To merge from ${recorded}, fetch it first.`,
        );
      }
      const common = { environment: environment.name, project: { id: project._id, name: project.name }, resources: countResources(files.keys()), notManaged, dryRun: opts.dryRun };

      if (!base && !opts.force && !opts.dryRun && config.pull.authors) {
        const head = (await gitState(config.root)).head;
        if (head && (await canCommit(config.root))) {
          const committed = await commitPull(config.root, environment.name, project.name, head, files, config, { owners, authors, people: people(api, (m) => output.warn(m), (m) => output.debug(m)) });
          output.result<PullResult>({ ...common, ...committed }, renderPull);
          return;
        }
      }
      if (!base) {
        const preservedOverrides = keepOverriddenFields(config, environment.name, files);
        keepCredentialPlaceholders(files, diskReader(config.root));
        const summary = writeFileSet(config.root, files, MANAGED_ROOTS, opts.dryRun);
        output.result<PullResult>({ ...common, ...summary, preservedOverrides, mode: 'write' }, renderPull);
        return;
      }
      const merged = await mergePull(config.root, environment.name, project.name, base, files, config, { owners, authors, people: people(api, (m) => output.warn(m), (m) => output.debug(m)) });
      output.result<PullResult>({ ...common, ...merged }, renderPull);
    });
};

/** Whether two reads of the deployed state name the same deploy record. */
function sameRecord(a: DeployedState, b: DeployedState): boolean {
  return Boolean(a.record) === Boolean(b.record) && a.record?.commit === b.record?.commit;
}

/** Reads a project file's text, or undefined if it does not exist. */
export type FileReader = (path: string) => string | undefined;

export function diskReader(root: string): FileReader {
  return (path) => {
    const full = join(root, path);
    return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
  };
}

/**
 * Three-way pull (SPEC.md §9): a commit on top of the deployed commit holds
 * the environment's state; merging it into the branch keeps the changes made
 * on both sides since the deploy. Overlapping edits become git conflicts.
 */
async function mergePull(root: string, envName: string, projectName: string, base: DeployedCommit, files: FileSet, config: ProjectConfig, attribution: Attribution): Promise<Omit<PullResult, 'environment' | 'project' | 'resources' | 'notManaged' | 'dryRun'>> {
  const short = base.commit.slice(0, 7);
  if (!(await canCommit(root))) {
    throw new ConfigError('git has no user.name / user.email here: pull merges the environment into the branch as a commit.', {
      code: 'pull.no_identity',
      hint: "Set them (git config user.name …; git config user.email …), or run 'cgy pull --force' to write the files without merging.",
    });
  }
  const baseFiles = await filesAtCommit(root, base.commit, MANAGED_ROOTS);
  if (!baseFiles) {
    throw new ConfigError(`Cannot read the deployed commit ${short} (${base.source === 'tag' ? base.tag : 'recorded in the environment'}).`, { code: 'pull.base_missing', hint: "Fetch it (git fetch; when it is from this clone's tag: git fetch --tags --force), or run 'cgy pull --force' to write the files without merging." });
  }
  // Overridden fields and secret variable names as they were at the deploy: the merge then
  // carries only the environment's real changes, and leaves the branch's values alone.
  const read: FileReader = (p) => baseFiles.get(p);
  const preservedOverrides = keepOverriddenFields(config, envName, files, read);
  keepCredentialPlaceholders(files, read);
  const texts = new Map([...files].map(([p, c]) => [p, serialize(c)]));

  const head = (await gitState(root)).head ?? base.commit;
  const baseInBranch = await isAncestor(root, base.commit, head);
  const { last: theirs, authors } = await authorCommits(root, base.commit, baseFiles, texts, envName, projectName, `since the deployed commit ${short}`, config, attribution);
  const empty = { added: [], changed: [], deleted: [], unchanged: texts.size };
  if (!theirs) return { ...empty, preservedOverrides, mode: 'merge', merge: { base: base.commit, baseInBranch } };

  const outcome = await mergeCommit(root, theirs.commit, `Merge the changes in ${envName} since ${short} (cgy pull)`);
  if (!outcome.ok) {
    if (outcome.conflicts.length > 0) {
      throw new CgyError(`The environment and the branch both changed these files since ${short}:\n${outcome.conflicts.map((p) => `  ${p}`).join('\n')}`, ExitCode.Error, {
        code: 'pull.conflicts',
        hint: "Resolve the conflicts and commit (git add …; git commit), or undo the merge with 'git merge --abort'.",
        details: { conflicts: outcome.conflicts, base: base.commit, commit: theirs.commit },
      });
    }
    throw new CgyError(`Merging the environment's changes failed: ${outcome.error ?? 'unknown error'}`, ExitCode.Error, { code: 'pull.merge_failed', details: { commit: theirs.commit } });
  }
  if (outcome.empty) return { ...empty, preservedOverrides, mode: 'merge', merge: { base: base.commit, baseInBranch, alreadyMerged: true } };
  const changes = await changedFiles(root, head, 'HEAD', MANAGED_ROOTS);
  return { ...changes, unchanged: Math.max(0, texts.size - changes.added.length - changes.changed.length), preservedOverrides, mode: 'merge', merge: { base: base.commit, commit: theirs.commit, baseInBranch }, ...(authors.length > 0 ? { authors } : {}) };
}

/**
 * Commits `texts` on top of `parent`: one commit per Cognigy user who made
 * the changes (pull.authors), oldest first, then the changes no one can be
 * named for; or one commit by whoever runs cgy. Returns the last commit.
 */
async function authorCommits(root: string, parent: string, parentFiles: Map<string, string>, texts: Map<string, string>, envName: string, projectName: string, since: string, config: ProjectConfig, attribution: Attribution): Promise<{ last?: { commit: string }; authors: PullAuthor[] }> {
  const stamp = new Date().toISOString();
  const groups = config.pull.authors ? groupByAuthor(parentFiles, texts, attribution.owners, attribution.authors) : [];
  const authors: PullAuthor[] = [];
  if (!groups.some((g) => g.userId)) {
    return { last: await commitOnTop(root, parent, MANAGED_ROOTS, texts, `cgy pull ${envName}: '${projectName}' as of ${stamp}\n\nThe environment's state, ${since}.\n`), authors };
  }
  // One commit per person, oldest change first: git blame names who changed what in Cognigy.
  let last: { commit: string } | undefined;
  let tree = parentFiles;
  for (const g of groups) {
    const who = g.userId ? await attribution.people(g.userId) : undefined;
    tree = applyPaths(tree, texts, g.paths);
    const list = g.paths.slice(0, 30).map((p) => `  ${p}`).join('\n') + (g.paths.length > 30 ? `\n  … and ${g.paths.length - 30} more` : '');
    const message = who
      ? `cgy pull ${envName}: changes by ${who.name} in '${projectName}'\n\nChanged in Cognigy, ${since}:\n${list}\n\nCognigy user ${g.userId}.\n`
      : `cgy pull ${envName}: other changes in '${projectName}' as of ${stamp}\n\nChanged in Cognigy, ${since}; no one to name (deletes, changes by the platform):\n${list}\n`;
    const made = await commitOnTop(root, last?.commit ?? parent, MANAGED_ROOTS, tree, message, who ? { ...who, ...(g.at ? { at: g.at } : {}) } : undefined);
    if (!made) continue;
    last = made;
    authors.push({ ...(who ? { name: who.name, email: who.email, userId: g.userId as string, resolved: who.resolved } : { name: '(unattributed)' }), files: g.paths });
  }
  return { last, authors };
}

/**
 * No deployed commit to merge from, but a branch to commit to (SPEC.md §9):
 * the environment's state is committed on top of HEAD, by author. The
 * resource folders are clean, so HEAD is what is on disk.
 */
async function commitPull(root: string, envName: string, projectName: string, head: string, files: FileSet, config: ProjectConfig, attribution: Attribution): Promise<Omit<PullResult, 'environment' | 'project' | 'resources' | 'notManaged' | 'dryRun'>> {
  const headFiles = (await filesAtCommit(root, head, MANAGED_ROOTS)) ?? new Map<string, string>();
  const read: FileReader = (p) => headFiles.get(p);
  const preservedOverrides = keepOverriddenFields(config, envName, files, read);
  keepCredentialPlaceholders(files, read);
  const texts = new Map([...files].map(([p, c]) => [p, serialize(c)]));
  const { last, authors } = await authorCommits(root, head, headFiles, texts, envName, projectName, `not in git yet (no deployed commit to compare with)`, config, attribution);
  if (!last) return { added: [], changed: [], deleted: [], unchanged: texts.size, preservedOverrides, mode: 'commit' };
  const outcome = await mergeCommit(root, last.commit, `cgy pull ${envName}`); // a fast-forward: HEAD is the first commit's parent
  if (!outcome.ok) throw new CgyError(`Committing the environment's state failed: ${outcome.error ?? outcome.conflicts.join(', ')}`, ExitCode.Error, { code: 'pull.merge_failed', details: { commit: last.commit } });
  const changes = await changedFiles(root, head, 'HEAD', MANAGED_ROOTS);
  return { ...changes, unchanged: Math.max(0, texts.size - changes.added.length - changes.changed.length), preservedOverrides, mode: 'commit', ...(authors.length > 0 ? { authors } : {}) };
}

/**
 * Fields that cognigy.yaml overrides for this environment describe the
 * environment, not the project: keep the value that is already in the files.
 */
export function keepOverriddenFields(config: ProjectConfig, envName: string, files: FileSet, read: FileReader = diskReader(config.root)): string[] {
  const kept: string[] = [];
  for (const [path, fields] of Object.entries(config.overrides[envName] ?? {})) {
    const next = files.get(path);
    if (!next || next.kind !== 'yaml') continue;
    const text = read(path);
    const current = text !== undefined ? (parse(text) as Record<string, unknown> | null) : null;
    for (const field of Object.keys(fields)) {
      if (current && field in current) next.data[field] = current[field];
      else delete next.data[field];
      kept.push(`${path}: ${field}`);
    }
  }
  return kept;
}

/**
 * Secrets (connection credentials, endpoint tokens) come back from the
 * platform as generated placeholders; keep the variable names already in the
 * files (they may have been chosen by hand).
 */
export function keepCredentialPlaceholders(files: FileSet, read: FileReader): void {
  for (const [path, content] of files) {
    if (content.kind !== 'yaml' || (content.data.$kind !== 'connection' && content.data.$kind !== 'endpoint')) continue;
    const text = read(path);
    if (text === undefined) continue;
    const current = parse(text) as Record<string, unknown> | null;
    if (current) keepPlaceholders(content.data, current);
  }
}

/** Where `next` has a placeholder and `current` has a placeholder at the same place, keep `current`'s. */
function keepPlaceholders(next: Record<string, unknown>, current: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(next)) {
    const old = current[k];
    if (typeof v === 'string' && v.startsWith('${env:') && typeof old === 'string' && old.startsWith('${env:')) next[k] = old;
    else if (v && typeof v === 'object' && !Array.isArray(v) && old && typeof old === 'object' && !Array.isArray(old)) {
      keepPlaceholders(v as Record<string, unknown>, old as Record<string, unknown>);
    }
  }
}

function renderPull(r: PullResult): string {
  const lines: string[] = [];
  if (r.mode === 'merge' && r.merge) {
    const since = r.merge.base.slice(0, 7);
    if (r.merge.alreadyMerged) lines.push(`This branch already has the changes in '${r.project.name}' (${r.environment}) since the deploy of ${since}.`);
    else if (!r.merge.commit) lines.push(`No changes in '${r.project.name}' (${r.environment}) since the deploy of ${since}.`);
    else {
      lines.push(`Merged the changes in '${r.project.name}' (${r.environment}) since the deploy of ${since}: ${r.added.length} added, ${r.changed.length} changed, ${r.deleted.length} removed.`);
      if (!r.merge.baseInBranch) lines.push(`The deployed commit ${since} was not in this branch; the merge brought in its history too.`);
      if (r.authors?.some((a) => a.userId)) lines.push(`Committed as the people who made the changes in Cognigy: ${r.authors.map((a) => `${a.name} (${a.files.length} file${a.files.length === 1 ? '' : 's'})`).join(', ')}.`);
    }
  } else if (r.mode === 'commit') {
    const n = r.added.length + r.changed.length + r.deleted.length;
    if (n === 0) lines.push(`The files match '${r.project.name}' (${r.environment}).`);
    else {
      lines.push(`Committed the state of '${r.project.name}' (${r.environment}): ${r.added.length} added, ${r.changed.length} changed, ${r.deleted.length} removed. (No deployed commit yet: compared with this branch.)`);
      if (r.authors?.some((a) => a.userId)) lines.push(`Committed as the people who made the changes in Cognigy: ${r.authors.map((a) => `${a.name} (${a.files.length} file${a.files.length === 1 ? '' : 's'})`).join(', ')}.`);
    }
  } else {
    const verb = r.dryRun ? 'Would write' : 'Wrote';
    lines.push(`${verb} ${r.resources} resources from '${r.project.name}' (${r.environment}): ${r.added.length} added, ${r.changed.length} changed, ${r.deleted.length} removed, ${r.unchanged} unchanged.`);
  }
  for (const p of r.added) lines.push(`  + ${p}`);
  for (const p of r.changed) lines.push(`  ~ ${p}`);
  for (const p of r.deleted) lines.push(`  - ${p}`);
  if (r.preservedOverrides.length > 0) lines.push(`Kept values for overridden fields: ${r.preservedOverrides.join(', ')}`);
  const nm = Object.entries(r.notManaged);
  if (nm.length > 0) lines.push(`Not managed yet: ${nm.map(([t, n]) => `${t} (${n})`).join(', ')}`);
  return lines.join('\n');
}
