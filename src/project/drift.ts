import { basename } from 'node:path';
import { parse } from 'yaml';
import { parseConfig, type ProjectConfig } from './config.js';
import { MANAGED_ROOTS } from './files.js';
import { canonicalKnowledgeFiles } from './knowledge.js';
import type { DeployedState, SettledDeployed } from './deployed.js';
import { commitsSince, filesAtCommit, type DeployedCommit, type TaggedCommit } from './git.js';
import { docsFromFiles } from './loader.js';
import { applyOverrides } from './overrides.js';
import { placeholderNames } from './placeholders.js';
import { computePlan, type Plan, type ResourceChange } from './plan.js';
import type { ActualState } from './state.js';

/**
 * Drift (SPEC.md §9, R14, R15): how the environment changed since the commit
 * last applied to it. The files at the deployed commit (with that commit's
 * overrides) are compared with the environment, exactly as `plan` compares
 * the current files.
 *
 * A drifted resource blocks `apply` only when applying would overwrite the
 * change: the environment differs from the current files too. A change made
 * in Cognigy and already pulled into git is not overwritten, so it does not
 * block; neither does one that apply cannot make (it leaves the resource).
 *
 * Pulled into git means: the current files match the environment, or a commit
 * since the deploy, in the current branch, matched it for that resource. The
 * second covers a pull that was merged with changes made in git (a conflict
 * resolved, or other lines of the same file edited): applying then changes the
 * resource, but on top of the Cognigy change, not over it. A change made in
 * Cognigy after that pull is drift again.
 */

/** How many commits since the deploy are searched for a pulled change. */
const MERGED_SEARCH_LIMIT = 50;

export type DriftChange = 'changed' | 'created' | 'deleted' | 'renamed';

export interface DriftedResource extends ResourceChange {
  /** What happened in the environment since the deploy. */
  change: DriftChange;
  /** Applying the current files would undo the change. */
  overwritten: boolean;
  /** A commit since the deploy, in this branch, that has the change (it was pulled and merged). */
  merged?: string;
}

export type Drift =
  | {
      checked: true;
      base: DeployedCommit;
      resources: DriftedResource[];
      /** The commit of the environment's deploy record, when `base` is a newer one, this clone's tag, whose changes the environment has (`settleDeployed`). */
      recorded?: string;
    }
  | { checked: false; reason: string };

/**
 * The commit the environment is (SPEC.md §9), decided once, after the
 * environment was read, for every command that uses it: `apply`'s check for
 * an older commit, drift, `pull`'s merge base, `status` and `release`.
 *
 * The deploy record decides, unless this clone's tag names a newer commit
 * (`newerTag`): a deploy that moved the tag and not the record (a cgy version
 * that only sets the tag, or a record that could not be written). A tag alone
 * proves nothing, it can as well be left over from before an older commit was
 * applied. So the content decides: of the resources the two commits differ
 * in, the environment has the tagged commit's version of at least one and the
 * recorded commit's version of none. Changes made in Cognigy since, to other
 * resources or to the same ones, do not change the answer: they are drift
 * against the tagged commit.
 */
export async function settleDeployed(config: ProjectConfig, envName: string, processEnv: NodeJS.ProcessEnv, deployed: DeployedState, actual: Pick<ActualState, 'files' | 'docs'>): Promise<SettledDeployed> {
  const { newerTag, ...state } = deployed;
  const rest = { ...state, settled: true as const };
  if (!rest.base || !newerTag) return rest;
  // An override whose variables are not set takes the environment's value: deciding needs no deployment secrets (pull has none).
  const recorded = await desiredAtCommit(config, envName, processEnv, rest.base.commit, actual.files);
  const tagged = await desiredAtCommit(config, envName, processEnv, newerTag.commit, actual.files);
  if (!recorded || !tagged) return rest;
  const between = computePlan(tagged, recorded, { desired: docsFromFiles(tagged), actual: docsFromFiles(recorded) });
  const notAsTagged = computePlan(tagged, actual.files, { desired: docsFromFiles(tagged), actual: actual.docs });
  const notAsRecorded = computePlan(recorded, actual.files, { desired: docsFromFiles(recorded), actual: actual.docs });
  // A resource is the same resource in every folder it has in the three: a folder missing on both sides is not "the same version".
  const id = identities([between, notAsTagged, notAsRecorded]);
  const ids = (plan: Plan) => new Set([...changedResources(plan)].map(id));
  const differ = ids(between);
  if (differ.size === 0) return rest;
  const otherThanTagged = ids(notAsTagged);
  const otherThanRecorded = ids(notAsRecorded);
  const asTagged = [...differ].filter((r) => !otherThanTagged.has(r));
  const asRecorded = [...differ].filter((r) => !otherThanRecorded.has(r));
  if (asTagged.length === 0 || asRecorded.length > 0) return rest;
  return { ...rest, base: newerTag, recorded: rest.base };
}

/** One name per resource: the folders a rename in any of `plans` joins are one resource. */
function identities(plans: Plan[]): (resource: string) => string {
  const parent = new Map<string, string>();
  const find = (r: string): string => {
    let at = r;
    for (let next = parent.get(at); next !== undefined && next !== at; next = parent.get(at)) at = next;
    return at;
  };
  for (const plan of plans) {
    for (const r of plan.renames) {
      const a = find(r.resource);
      const b = find(r.from);
      if (a !== b) parent.set(a, b);
    }
  }
  return find;
}

/**
 * `deployed`: the commit the environment is (`settleDeployed`). `untouched`:
 * resources in the plan that apply leaves alone (changes it cannot make).
 */
export async function detectDrift(config: ProjectConfig, envName: string, processEnv: NodeJS.ProcessEnv, deployed: SettledDeployed, actual: ActualState, plan: Plan, untouched: string[] = []): Promise<Drift> {
  const base = deployed.base;
  if (!base) return { checked: false, reason: deployed.reason ?? 'the deployed commit is not known' };
  const files = await desiredAtCommit(config, envName, processEnv, base.commit);
  if (!files) return { checked: false, reason: `cannot read the deployed commit ${base.commit.slice(0, 7)}` };

  const sinceDeploy = computePlan(files, actual.files, { desired: docsFromFiles(files), actual: actual.docs });
  const resources = driftedResources(sinceDeploy, plan, untouched);
  await markMerged(config, envName, processEnv, actual, base.commit, resources);
  return { checked: true, base, resources, ...(deployed.recorded ? { recorded: deployed.recorded.commit } : {}) };
}

/**
 * The managed files of `commit` as they would be applied: with the overrides in that commit's cognigy.yaml.
 * With `environment` (its files), an override whose variables are not set takes the environment's value instead.
 */
async function desiredAtCommit(config: ProjectConfig, envName: string, processEnv: NodeJS.ProcessEnv, commit: string, environment?: Map<string, string>): Promise<Map<string, string> | undefined> {
  const files = await filesAtCommit(config.root, commit, MANAGED_ROOTS);
  if (!files) return undefined;
  // The overrides as they were at that commit; the config file may have changed since.
  // It is cognigy.yaml, or the file given with --config (in the project root).
  const configFile = basename(config.path);
  const configText = (await filesAtCommit(config.root, commit, [configFile]))?.get(configFile);
  let atCommit = config;
  if (configText !== undefined) {
    try {
      atCommit = parseConfig(configText, `${configFile} at ${commit.slice(0, 7)}`);
    } catch {
      // An older cognigy.yaml this version cannot read: use the current overrides.
    }
  }
  canonicalKnowledgeFiles(files);
  const overrides = environment ? { ...atCommit.overrides, [envName]: withoutUnset(atCommit.overrides[envName] ?? {}, processEnv, environment) } : atCommit.overrides;
  applyOverrides(files, { ...atCommit, overrides, root: config.root }, envName, processEnv);
  return files;
}

/** The overrides, with the environment's value for each field whose variables are not set (none: the commit's own value). */
function withoutUnset(overrides: Record<string, Record<string, unknown>>, processEnv: NodeJS.ProcessEnv, environment: Map<string, string>): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [path, fields] of Object.entries(overrides)) {
    let current: Record<string, unknown> | undefined;
    try {
      const text = environment.get(path);
      current = text === undefined ? undefined : (parse(text) as Record<string, unknown>);
    } catch {
      current = undefined;
    }
    const kept: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(fields)) {
      if (placeholderNames(value).every((n) => processEnv[n] !== undefined && processEnv[n] !== '')) kept[field] = value;
      else if (current && field in current) kept[field] = current[field];
    }
    out[path] = kept;
  }
  return out;
}

/**
 * Clears `overwritten` for drifted resources whose environment state a commit
 * since the deploy in HEAD's history had: `cgy pull` commits the environment's
 * state on top of the deployed commit and merges it, so after a pull that
 * merged with changes made in git, that commit is in the branch.
 */
async function markMerged(config: ProjectConfig, envName: string, processEnv: NodeJS.ProcessEnv, actual: ActualState, base: string, resources: DriftedResource[]): Promise<void> {
  const open = new Map(resources.filter((r) => r.overwritten).map((r) => [r.resource, r]));
  if (open.size === 0) return;
  const paths = [...new Set([...open.values()].flatMap((r) => r.files.map((f) => f.path)))];
  for (const commit of await commitsSince(config.root, base, 'HEAD', paths, MERGED_SEARCH_LIMIT)) {
    const files = await desiredAtCommit(config, envName, processEnv, commit);
    if (!files) continue;
    const differs = changedResources(computePlan(files, actual.files, { desired: docsFromFiles(files), actual: actual.docs }));
    for (const [name, r] of open) {
      if (differs.has(name)) continue;
      r.overwritten = false;
      r.merged = commit;
      open.delete(name);
    }
    if (open.size === 0) return;
  }
}

function changedResources(plan: Plan): Set<string> {
  const out = new Set<string>();
  for (const c of [...plan.creates, ...plan.updates, ...plan.deletes]) out.add(c.resource);
  for (const r of plan.renames) {
    out.add(r.resource);
    out.add(r.from);
  }
  return out;
}

/**
 * `sinceDeploy` compares the deployed files (as desired) with the environment:
 * a resource to create there was deleted in the environment, one to delete was
 * created in it. `plan` is the current files against the environment;
 * `untouched` are resources in it that apply does not change.
 */
export function driftedResources(sinceDeploy: Plan, plan: Plan, untouched: string[] = []): DriftedResource[] {
  const pending = changedResources(plan);
  for (const u of untouched) pending.delete(u);
  const out: DriftedResource[] = [];
  const add = (c: ResourceChange, change: DriftChange, names: string[]) => out.push({ ...c, change, overwritten: names.some((n) => pending.has(n)) });
  for (const c of sinceDeploy.updates) add(c, 'changed', [c.resource]);
  for (const c of sinceDeploy.deletes) add(c, 'created', [c.resource]);
  for (const c of sinceDeploy.creates) add(c, 'deleted', [c.resource]);
  // In the environment the resource is now at `from`.
  for (const r of sinceDeploy.renames) add({ resource: r.from, files: r.files }, 'renamed', [r.resource, r.from]);
  return out.sort((a, b) => a.resource.localeCompare(b.resource));
}

export function blockingDrift(drift: Drift): DriftedResource[] {
  return drift.checked ? drift.resources.filter((r) => r.overwritten) : [];
}

export function hasDrift(drift: Drift): boolean {
  return drift.checked && drift.resources.length > 0;
}

const VERB: Record<DriftChange, string> = { changed: 'changed', created: 'created', deleted: 'deleted', renamed: 'renamed' };

function keepsText(r: DriftedResource): string {
  if (r.overwritten) return 'apply would undo it';
  return r.merged ? `apply keeps it (merged in ${r.merged.slice(0, 7)})` : 'apply keeps it';
}

export function renderDriftText(drift: Drift): string {
  if (!drift.checked) return `Drift not checked: ${drift.reason}.`;
  const since = `since the deploy of ${drift.base.commit.slice(0, 7)} (${drift.base.date.slice(0, 10)})`;
  const recorded = recordedNote(drift);
  if (drift.resources.length === 0) return [`No drift ${since}.`, ...(recorded ? [recorded] : [])].join('\n');
  const lines = [`Changed in Cognigy ${since}:`];
  for (const r of drift.resources) {
    lines.push(`  ! ${r.resource}  ${VERB[r.change]}, ${keepsText(r)}`);
  }
  const blocking = blockingDrift(drift).length;
  if (blocking > 0) lines.push(`${blocking} would be overwritten: pull them into git (cgy pull) or apply with --discard-drift.`);
  if (recorded) lines.push(recorded);
  // Without a deploy record that can be read. git does not move a tag it already has on a plain fetch: a clone's tag can be behind the real deploy.
  else if (drift.base.source === 'tag') lines.push(tagNote(drift.base));
  return lines.join('\n');
}

export function renderDriftMarkdown(drift: Drift): string {
  if (!drift.checked) return `Drift not checked: ${drift.reason}.\n`;
  const recorded = recordedNote(drift);
  const tagOnly = !recorded && drift.base.source === 'tag' ? tagNote(drift.base) : undefined;
  const note = recorded ?? tagOnly;
  if (drift.resources.length === 0) return [`No drift since the deploy of \`${drift.base.commit.slice(0, 7)}\`.`, ...(recorded ? ['', recorded] : []), ''].join('\n');
  return [
    `#### ⚠️ Changed in Cognigy since the deploy of \`${drift.base.commit.slice(0, 7)}\``,
    '',
    '| Resource | Change | Apply |',
    '|---|---|---|',
    ...drift.resources.map((r) => `| \`${r.resource}\` | ${VERB[r.change]} | ${r.overwritten ? '**would undo it**' : r.merged ? `keeps it (merged in \`${r.merged.slice(0, 7)}\`)` : 'keeps it'} |`),
    '',
    ...(note ? [note, ''] : []),
  ].join('\n');
}

/** The record names an older commit than the one the environment has (`settleDeployed`). */
function recordedNote(drift: Extract<Drift, { checked: true }>): string | undefined {
  if (!drift.recorded || drift.base.source !== 'tag') return undefined;
  const tagged = drift.base.commit.slice(0, 7);
  return `(The deploy record names ${drift.recorded.slice(0, 7)}; the environment has the changes of ${tagged}, this clone's ${drift.base.tag} tag, so ${tagged} counts as deployed. The next 'cgy apply --yes' records the commit it deploys.)`;
}

function tagNote(base: TaggedCommit): string {
  return `(Compared with this clone's ${base.tag} tag, not with a deploy record in the environment. If others deploy too, refresh the tag first: git fetch --tags --force)`;
}
