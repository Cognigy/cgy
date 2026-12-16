import { parse } from 'yaml';
import { ApiClient } from '../api/client.js';
import { listAll } from '../api/list.js';
import { readEndpoints, updateEndpoint } from '../api/endpoints.js';
import { SnapshotLimitError, createSnapshot, deleteSnapshot, downloadSnapshot, listSnapshots, uploadSnapshot, type Snapshot } from '../api/snapshots.js';
import { CgyError, ConfigError, DriftError, ExitCode, UsageError } from '../errors.js';
import type { CommandContext, CommandRegistrar } from '../main.js';
import type { Output, Style } from '../output.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment, type ProjectConfig, type ResolvedEnvironment } from '../project/config.js';
import { detectDrift, renderDriftText, settleDeployed } from '../project/drift.js';
import { deployedState } from '../project/deployed.js';
import { filesAtCommit, releasedTag, tagReleased } from '../project/git.js';
import { readKnowledgeStores } from '../api/knowledge.js';
import { MANAGED_ROOTS } from '../project/files.js';
import { storeReferences } from '../project/knowledge.js';
import { docsFromFiles } from '../project/loader.js';
import {
  currentRelease,
  missingConnections,
  movedFrom,
  overrideDifferences,
  prunable,
  releaseDescription,
  releaseName,
  releaseScope,
  releasesOf,
  rollbackTarget,
  unpromoted,
  type EndpointTarget,
  type Release,
  type ReleaseConnection,
} from '../project/release.js';
import { actualState } from '../project/state.js';
import { findProject } from './status.js';

export interface ReleaseResult {
  environment: string;
  project: { id: string; name: string };
  commit: string;
  snapshot: { id: string; name: string };
  endpoints: string[];
  /** `candidate`: the release went to the candidate endpoints only (`release.candidate`); promote it next. */
  stage: 'candidate' | 'customers';
  /** Nothing to do: the endpoints already serve a release of this commit. */
  alreadyReleased: boolean;
  /** The candidate this one replaced, never promoted: deleted. */
  discarded?: string;
  /** Older release snapshots deleted (the newest `keep` and any in use stay). */
  pruned: string[];
  tag?: string;
  /** `release --from`: the environment whose release was moved here. */
  from?: string;
}

export interface PromoteResult {
  environment: string;
  project: { id: string; name: string };
  commit: string;
  snapshot: { id: string; name: string };
  /** The customer endpoints, now serving the candidate's release. */
  endpoints: string[];
  from?: { name: string; commit: string };
  alreadyReleased: boolean;
  tag?: string;
}

export interface RollbackResult {
  environment: string;
  project: { id: string; name: string };
  from?: { name: string; commit: string };
  to: { name: string; commit: string };
  endpoints: string[];
  tag?: string;
}

interface Connected {
  config: ProjectConfig;
  environment: ResolvedEnvironment;
  api: ApiClient;
  project: { _id: string; name: string };
  output: Output;
  env: NodeJS.ProcessEnv;
  yes: boolean;
}

async function connect(context: () => CommandContext): Promise<Connected> {
  const { output, options, cwd, env } = context();
  const config = loadConfig(findConfig(cwd, options.config));
  const environment = resolveEnvironment(selectEnvironment(config, options.env), env);
  const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
  const project = await findProject(api, environment.projectRef);
  return { config, environment, api, project, output, env, yes: options.yes };
}

/** The project's endpoints and what each serves. */
export const targets = async (api: ApiClient, projectId: string): Promise<EndpointTarget[]> =>
  (await readEndpoints(api, projectId)).map((e) => ({
    _id: String(e._id),
    name: String(e.name),
    entrypoint: String(e.entrypoint ?? ''),
    overrideSnapshotConnections: e.overrideSnapshotConnections === true,
  }));

/**
 * Points the endpoints at the snapshot. They use their own project's
 * connections, not the snapshot's: credentials stay with the environment
 * (and a snapshot from another environment runs with this one's keys).
 */
async function switchEndpoints(c: Connected, endpoints: EndpointTarget[], to: Snapshot): Promise<void> {
  for (const e of endpoints) {
    if (e.entrypoint === to._id && e.overrideSnapshotConnections) continue;
    c.output.info(`Switching endpoint '${e.name}' to ${to.name} …`);
    await updateEndpoint(c.api, e._id, { entrypoint: to._id, overrideSnapshotConnections: true });
  }
}

export const releaseCommand: CommandRegistrar = (program, context) => {
  program
    .command('release')
    .description("Snapshot the environment as its deployed commit and make its endpoints serve that snapshot")
    .option('--force', 'release even if the environment differs from the deployed commit', false)
    .option('--promote', "switch the customer endpoints to the release the candidate endpoints serve (release.candidate)", false)
    .option('--commit <commit>', 'with --promote: only if the candidate is this commit (prefix)')
    .option('--from <env>', "release what another environment's customers have (its release snapshot, moved here) instead of snapshotting this one")
    .addHelpText(
      'after',
      '\nThe environment must match the commit last applied to it (its deploy record; the cgy/deployed/<env> tag when it has none). With release.candidate in cognigy.yaml, a release goes to the candidate endpoints first; test it there, then run release --promote. With --from, the release is the one tested in the other environment, moved here. Shows what it does and needs --yes.',
    )
    .action(async (opts: { force: boolean; promote: boolean; commit?: string; from?: string }) => {
      if (opts.commit && !opts.promote) throw new UsageError('--commit only goes with --promote', { code: 'release.usage' });
      if (opts.from && opts.promote) throw new UsageError('--from does not go with --promote: promote the candidate the move staged', { code: 'release.usage' });
      const c = await connect(context);
      if (opts.promote) return promote(c, opts.commit);
      if (opts.from) return releaseFrom(c, opts.from, opts.force);
      const { config, environment, api, project, output } = c;

      const read = await deployedState(api, project._id, config.root, environment.name, { debug: (m) => output.debug(m) });
      if (!read.base) {
        throw new ConfigError(`'${environment.name}' has no deployed commit to release: ${read.reason ?? 'it is not known'}`, {
          code: 'release.not_deployed',
          hint: read.record ? undefined : `Run 'cgy apply --env ${environment.name}' from a clean commit first.`,
        });
      }
      // The snapshot must be the deployed commit: nothing changed in Cognigy since the deploy.
      output.info(`Checking that '${project.name}' (${environment.name}) has not changed since the deploy …`);
      const actual = await actualState(api, project._id, `release-${environment.name}`, config.knowledge);
      // The commit the environment is: the record's, or a newer one of this clone's tag whose changes it has.
      const state = await settleDeployed(config, environment.name, c.env, read, actual);
      const drift = await detectDrift(config, environment.name, c.env, state, actual, { creates: [], updates: [], renames: [], deletes: [], unchanged: 0 });
      // Snapshots do not contain endpoints (ADR 0001 S1): changes to them do not change the release.
      const changed = drift.checked ? drift.resources.filter((r) => !r.resource.startsWith('endpoints/')) : [];
      const deployed = drift.checked ? drift.base : (state.base ?? read.base);
      if (drift.checked && drift.recorded) output.info(renderDriftText(drift));
      if (changed.length > 0 && !opts.force) {
        throw new DriftError(`'${environment.name}' changed since the deploy of ${deployed.commit.slice(0, 7)}: ${changed.map((r) => `${r.resource} (${r.change})`).join(', ')}. A release would not be that commit.`, {
          code: 'release.drift',
          hint: `Apply the commit again (cgy apply --env ${environment.name} --discard-drift), or pull the change into git and apply that; --force releases anyway.`,
          details: { drift: changed },
        });
      }

      const scope = releaseScope(await targets(api, project._id), environment.release, environment.name);
      const staging = scope.candidate.length > 0;
      const endpoints = staging ? scope.candidate : scope.customer;
      const releases = releasesOf(await listSnapshots(api, project._id), environment.name, movedFrom(config.environments, environment.name));
      const serving = new Set(endpoints.map((e) => e.entrypoint));
      const same = releases.find((r) => serving.size === 1 && serving.has(r._id) && r.commit === deployed.commit);
      const name = releaseName(environment.name, deployed.commit, new Date());
      const result: ReleaseResult = {
        environment: environment.name,
        project: { id: project._id, name: project.name },
        commit: deployed.commit,
        snapshot: { id: same?._id ?? '', name: same?.name ?? name },
        endpoints: endpoints.map((e) => e.name),
        stage: staging ? 'candidate' : 'customers',
        alreadyReleased: Boolean(same),
        pruned: [],
      };
      if (same && !opts.force) {
        output.result(result, (r) => `'${r.environment}' already serves ${r.commit.slice(0, 7)} (${r.snapshot.name}).`);
        return;
      }

      const what = `${staging ? 'the candidate ' : ''}${endpoints.map((e) => `'${e.name}'`).join(', ')}`;
      output.info(`Release ${deployed.commit.slice(0, 7)} (${deployed.subject}) to '${environment.name}': snapshot '${name}', then switch ${what} to it.`);
      if (!c.yes) throw new UsageError('Nothing was changed. Re-run with --yes to release.', { code: 'release.not_confirmed' });

      await deliver(c, { scope, releases, result, what: 'Creating the snapshot', make: () => createSnapshot(api, project._id, name, releaseDescription(environment.name, deployed.commit, deployed.subject)) });
    });
};

export const rollbackCommand: CommandRegistrar = (program, context) => {
  program
    .command('rollback')
    .description('Make the endpoints serve the previous release again (or the release of --to <commit>)')
    .option('--to <commit>', 'the release to go back to, by commit (prefix) or snapshot name')
    .addHelpText('after', "\nOnly the endpoints change: the project keeps what was applied last. Shows what it does and needs --yes.")
    .action(async (opts: { to?: string }) => {
      const c = await connect(context);
      const { config, environment, api, project, output } = c;
      const endpoints = releaseScope(await targets(api, project._id), environment.release, environment.name).customer;
      const releases = releasesOf(await listSnapshots(api, project._id), environment.name, movedFrom(config.environments, environment.name));
      const current = currentRelease(endpoints, releases, environment.name);
      const target: Release = rollbackTarget(releases, current, opts.to, environment.name);
      const result: RollbackResult = {
        environment: environment.name,
        project: { id: project._id, name: project.name },
        ...(current ? { from: { name: current.name, commit: current.commit } } : {}),
        to: { name: target.name, commit: target.commit },
        endpoints: endpoints.map((e) => e.name),
      };
      if (current?._id === target._id) {
        output.result(result, (r) => `'${r.environment}' already serves ${r.to.name}.`);
        return;
      }
      output.info(`Roll back '${environment.name}' from ${current?.name ?? 'the live project'} to ${target.name}: switch ${endpoints.map((e) => `'${e.name}'`).join(', ')}.`);
      if (!c.yes) throw new UsageError('Nothing was changed. Re-run with --yes to roll back.', { code: 'rollback.not_confirmed' });
      await switchEndpoints(c, endpoints, target);
      if (await tagReleased(config.root, environment.name, target.commit)) result.tag = releasedTag(environment.name);
      else output.warn(`commit ${target.commit.slice(0, 7)} is not in this repository: ${releasedTag(environment.name)} not moved`);
      output.result(result, (r) => renderRollback(r, output.style));
    });
};

interface Delivery {
  scope: { customer: EndpointTarget[]; candidate: EndpointTarget[] };
  /** The environment's releases before this one. */
  releases: Release[];
  result: ReleaseResult;
  /** Makes the snapshot (created here, or moved from another environment). */
  make: () => Promise<Snapshot>;
  what: string;
}

/**
 * Makes the release snapshot and switches the endpoints in scope to it
 * (the candidates, if any), then keeps `release.keep` releases. When the
 * project has as many snapshots as it may, the oldest unused release goes
 * first.
 */
async function deliver(c: Connected, d: Delivery): Promise<void> {
  const { config, environment, api, project, output } = c;
  const { scope, releases, result } = d;
  const staging = scope.candidate.length > 0;
  const endpoints = staging ? scope.candidate : scope.customer;
  const serving = new Set(endpoints.map((e) => e.entrypoint));
  const inUse = new Set((await targets(api, project._id)).map((e) => e.entrypoint));
  output.info(`${d.what} …`);
  let snapshot: Snapshot;
  try {
    snapshot = await d.make();
  } catch (error) {
    if (!(error instanceof SnapshotLimitError)) throw error;
    // Make room: the oldest release snapshot of this environment that nothing uses.
    const [oldest] = prunable(releases, 1, inUse);
    if (!oldest) throw new SnapshotLimitError(`${error.message} No release snapshot of '${environment.name}' can be deleted (all are in use or the latest); delete a snapshot in Cognigy.`);
    output.info(`The project has as many snapshots as it may; deleting the oldest release, ${oldest.name} …`);
    await deleteSnapshot(api, oldest._id);
    result.pruned.push(oldest.name);
    snapshot = await d.make();
  }
  result.snapshot = { id: snapshot._id, name: snapshot.name };
  await switchEndpoints(c, endpoints, snapshot);
  const previous = releases.find((r) => serving.has(r._id));
  const live = staging ? releases.find((r) => scope.customer.some((e) => e.entrypoint === r._id)) : previous;
  if (staging) {
    // The candidate this one replaces, if customers never had it: not a release to roll back to.
    const old = unpromoted(previous, live);
    if (old && old._id !== snapshot._id && !(await targets(api, project._id)).some((e) => e.entrypoint === old._id)) {
      output.info(`Deleting the earlier candidate ${old.name}, which was never promoted …`);
      await deleteSnapshot(api, old._id);
      result.discarded = old.name;
    }
  } else if (await tagReleased(config.root, environment.name, result.commit)) result.tag = releasedTag(environment.name);
  else output.warn(`commit ${result.commit.slice(0, 7)} is not in this repository: ${releasedTag(environment.name)} not moved`);

  // Keep the newest releases, the one just made, the one customers have (and before it, for rollback), and anything in use.
  const now = releasesOf(await listSnapshots(api, project._id), environment.name, movedFrom(config.environments, environment.name));
  const used = new Set((await targets(api, project._id)).map((e) => e.entrypoint));
  for (const r of prunable(now, environment.release.keep, used, new Set([snapshot._id, previous?._id ?? '', live?._id ?? '']))) {
    output.info(`Deleting old release ${r.name} …`);
    await deleteSnapshot(api, r._id);
    result.pruned.push(r.name);
  }
  output.result(result, (r) => renderRelease(r, output.style));
}

/** The connections in the files of a commit; undefined when the commit is not in this repository. */
async function connectionsAt(root: string, commit: string): Promise<ReleaseConnection[] | undefined> {
  const files = await filesAtCommit(root, commit, ['connections']);
  if (!files) return undefined;
  const out: ReleaseConnection[] = [];
  for (const [path, text] of files) {
    if (!path.endsWith('/connection.yaml')) continue;
    const doc = parse(text) as { name?: unknown; referenceId?: unknown } | null;
    if (typeof doc?.referenceId === 'string') out.push({ name: String(doc.name ?? path), referenceId: doc.referenceId });
  }
  return out;
}

/** Names of the knowledge stores the files of a commit refer to; undefined when the commit is not in this repository. */
async function storesAt(root: string, commit: string): Promise<string[] | undefined> {
  const files = await filesAtCommit(root, commit, MANAGED_ROOTS);
  if (!files) return undefined;
  try {
    return [...storeReferences(docsFromFiles(files)).keys()].sort();
  } catch {
    return undefined;
  }
}

/**
 * `release --from <env>`: the release the other environment's customers
 * have, tested there, becomes this environment's: its snapshot is copied
 * into this project (it keeps its name and description) and the endpoints
 * switch to it, with this environment's connections.
 */
async function releaseFrom(c: Connected, from: string, force: boolean): Promise<void> {
  const { config, environment, api, project, output } = c;
  if (from === environment.name) throw new UsageError(`--from names the environment being released (${from})`, { code: 'release.usage' });
  const source = resolveEnvironment(selectEnvironment(config, from), c.env);
  const sourceApi = new ApiClient({ baseUrl: source.baseUrl, apiKey: source.apiKey, environment: source.name, debug: (m) => output.debug(m) });
  const sourceProject = await findProject(sourceApi, source.projectRef);
  const sourceReleases = releasesOf(await listSnapshots(sourceApi, sourceProject._id), source.name, movedFrom(config.environments, source.name));
  const release = currentRelease(releaseScope(await targets(sourceApi, sourceProject._id), source.release, source.name).customer, sourceReleases, source.name);
  if (!release) {
    throw new CgyError(`The customer endpoints of '${from}' do not serve a release, so there is none to move`, ExitCode.Error, {
      code: 'release.from_nothing',
      hint: `Release it there first: cgy release --env ${from}${source.release.candidate ? ' (and --promote)' : ''}.`,
    });
  }
  const short = release.commit.slice(0, 7);

  const scope = releaseScope(await targets(api, project._id), environment.release, environment.name);
  const staging = scope.candidate.length > 0;
  const endpoints = staging ? scope.candidate : scope.customer;
  const releases = releasesOf(await listSnapshots(api, project._id), environment.name, movedFrom(config.environments, environment.name));
  const serving = new Set(endpoints.map((e) => e.entrypoint));
  const same = releases.find((r) => serving.size === 1 && serving.has(r._id) && r.commit === release.commit);
  const result: ReleaseResult = {
    environment: environment.name,
    project: { id: project._id, name: project.name },
    commit: release.commit,
    snapshot: { id: same?._id ?? '', name: same?.name ?? release.name },
    endpoints: endpoints.map((e) => e.name),
    stage: staging ? 'candidate' : 'customers',
    alreadyReleased: Boolean(same),
    pruned: [],
    from,
  };
  if (same && !force) {
    output.result(result, (r) => `'${r.environment}' already serves ${r.commit.slice(0, 7)} (${r.snapshot.name}).`);
    return;
  }

  // The endpoints use this project's connections in place of the snapshot's, matched by referenceId: one it lacks would keep the other environment's credentials.
  const needed = await connectionsAt(config.root, release.commit);
  if (!needed) output.warn(`commit ${short} is not in this repository: could not check that '${environment.name}' has the connections the release uses`);
  else {
    const have = await listAll<{ referenceId: string }>(api, 'core', '/connections', { projectId: project._id });
    const missing = missingConnections(needed, have);
    if (missing.length > 0 && !force) {
      throw new ConfigError(`'${environment.name}' does not have connections the release uses: ${missing.map((m) => m.name).join(', ')}. Its endpoints would use the credentials of '${from}'.`, {
        code: 'release.missing_connections',
        hint: `Apply the commit to '${environment.name}' first (cgy apply --env ${environment.name}), which creates them with its own credentials; --force releases anyway.`,
        details: { missing },
      });
    }
  }
  // Snapshots do not contain knowledge stores (ADR 0001 S1): agents in it search stores by referenceId, which differs per environment for stores made there.
  const storeNames = await storesAt(config.root, release.commit);
  if (!storeNames) output.warn(`commit ${short} is not in this repository: could not check the knowledge stores the release uses`);
  else if (storeNames.length > 0) {
    const [ours, theirs] = await Promise.all([readKnowledgeStores(api, project._id), readKnowledgeStores(sourceApi, sourceProject._id)]);
    const differ = storeNames.filter((n) => {
      const a = theirs.find((s) => s.name === n);
      const b = ours.find((s) => s.name === n);
      return !a || !b || a.referenceId !== b.referenceId;
    });
    if (differ.length > 0 && !force) {
      throw new ConfigError(
        `The release uses knowledge stores that '${environment.name}' has under another referenceId, or not at all: ${differ.join(', ')}. Snapshots do not contain stores, so a release from '${from}' would search '${from}'s stores, which '${environment.name}' cannot find.`,
        {
          code: 'release.knowledge_stores',
          hint: `Release '${environment.name}''s own project instead (cgy apply --env ${environment.name}, then cgy release --env ${environment.name}), or copy the stores with cgy knowledge copy, which keeps their referenceId; --force releases anyway.`,
          details: { stores: differ },
        },
      );
    }
  }
  const differing = overrideDifferences(config.overrides, from, environment.name);
  if (differing.length > 0) {
    output.warn(`the release has the values of '${from}' for what cognigy.yaml overrides differently in '${environment.name}': ${differing.join(', ')}. Endpoints, and connection credentials, stay '${environment.name}'s.`);
  }
  // The record's commit counts also when this clone does not have it: only the id is compared.
  // Only for a warning: a record that cannot be read is reported, and the clone's tag is used.
  const state = await deployedState(api, project._id, config.root, environment.name, { debug: (m) => output.debug(m), unread: (m) => output.warn(m) });
  const deployed = state.record?.commit ?? state.base?.commit;
  if (deployed !== release.commit) {
    output.warn(`the project '${project.name}' is ${deployed ? deployed.slice(0, 7) : 'not a deployed commit'}, not ${short}: plan, pull and drift compare files with the project, the endpoints will serve ${short}. Apply ${short} to '${environment.name}' to keep them the same.`);
  }

  const what = `${staging ? 'the candidate ' : ''}${endpoints.map((e) => `'${e.name}'`).join(', ')}`;
  output.info(`Release ${short} from '${from}' to '${environment.name}': copy ${release.name} into '${project.name}', then switch ${what} to it.`);
  if (!c.yes) throw new UsageError('Nothing was changed. Re-run with --yes to release.', { code: 'release.not_confirmed' });

  // Copied before (and rolled back from since): used again.
  const copied = releases.find((r) => r.name === release.name && r.commit === release.commit);
  let file: Buffer | undefined;
  await deliver(c, {
    scope,
    releases,
    result,
    what: copied ? `Using ${copied.name}, copied before` : `Copying ${release.name} from '${from}'`,
    make: async () => copied ?? uploadSnapshot(api, project._id, (file ??= await downloadSnapshot(sourceApi, release._id)), `${release.name.replace(/\s+/g, '-')}.csnap`),
  });
}

/** The candidate's release goes to the customer endpoints. */
async function promote(c: Connected, commit: string | undefined): Promise<void> {
  const { config, environment, api, project, output } = c;
  const scope = releaseScope(await targets(api, project._id), environment.release, environment.name);
  if (scope.candidate.length === 0) {
    throw new ConfigError(`'${environment.name}' has no candidate endpoints to promote from`, {
      code: 'release.no_candidate',
      hint: `List them in cognigy.yaml: environments.${environment.name}.release.candidate.`,
    });
  }
  const releases = releasesOf(await listSnapshots(api, project._id), environment.name, movedFrom(config.environments, environment.name));
  const staged = currentRelease(scope.candidate, releases, environment.name);
  if (!staged) {
    throw new CgyError(`The candidate endpoints of '${environment.name}' do not serve a release`, ExitCode.Error, {
      code: 'release.nothing_staged',
      hint: `Run 'cgy release --env ${environment.name}' first.`,
    });
  }
  if (commit && !staged.commit.startsWith(commit)) {
    throw new CgyError(`The candidate of '${environment.name}' is ${staged.commit.slice(0, 7)} (${staged.name}), not ${commit}`, ExitCode.Error, {
      code: 'release.candidate_changed',
      hint: 'Someone released another commit since; test that one, or promote it on purpose without --commit.',
    });
  }
  const live = currentRelease(scope.customer, releases, environment.name);
  const result: PromoteResult = {
    environment: environment.name,
    project: { id: project._id, name: project.name },
    commit: staged.commit,
    snapshot: { id: staged._id, name: staged.name },
    endpoints: scope.customer.map((e) => e.name),
    ...(live ? { from: { name: live.name, commit: live.commit } } : {}),
    alreadyReleased: scope.customer.every((e) => e.entrypoint === staged._id && e.overrideSnapshotConnections),
  };
  if (result.alreadyReleased) {
    output.result(result, (r) => `'${r.environment}' already serves ${r.commit.slice(0, 7)} (${r.snapshot.name}).`);
    return;
  }
  output.info(`Promote ${staged.name} in '${environment.name}': switch ${scope.customer.map((e) => `'${e.name}'`).join(', ')} from ${live?.name ?? 'the live project'} to it.`);
  if (!c.yes) throw new UsageError('Nothing was changed. Re-run with --yes to promote.', { code: 'release.not_confirmed' });
  await switchEndpoints(c, scope.customer, staged);
  if (await tagReleased(config.root, environment.name, staged.commit)) result.tag = releasedTag(environment.name);
  else output.warn(`commit ${staged.commit.slice(0, 7)} is not in this repository: ${releasedTag(environment.name)} not moved`);
  output.result(result, (r) => {
    const lines = [output.style.ok(`Promoted ${r.commit.slice(0, 7)} in '${r.project.name}' (${r.environment}): ${r.endpoints.map((e) => `'${e}'`).join(', ')} now serve${r.endpoints.length === 1 ? 's' : ''} ${r.snapshot.name}.`)];
    if (r.tag) lines.push(`Tagged ${r.commit.slice(0, 7)} as ${r.tag}; push it: git push -f origin ${r.tag}`);
    return lines.join('\n');
  });
}

function renderRelease(r: ReleaseResult, s: Style): string {
  if (r.stage === 'candidate') {
    const lines = [s.ok(`Staged ${r.commit.slice(0, 7)}${r.from ? ` from '${r.from}'` : ''} in '${r.project.name}' (${r.environment}): ${r.endpoints.map((e) => `'${e}'`).join(', ')} now serve${r.endpoints.length === 1 ? 's' : ''} ${r.snapshot.name}. Customers still have the previous release.`)];
    if (r.discarded) lines.push(`Deleted the earlier candidate ${r.discarded} (never promoted).`);
    if (r.pruned.length > 0) lines.push(`Deleted old releases: ${r.pruned.join(', ')}`);
    lines.push(`Test it there, then: cgy release --env ${r.environment} --promote --commit ${r.commit.slice(0, 7)} --yes`);
    return lines.join('\n');
  }
  const lines = [s.ok(`Released ${r.commit.slice(0, 7)}${r.from ? ` from '${r.from}'` : ''} to '${r.project.name}' (${r.environment}): ${r.endpoints.map((e) => `'${e}'`).join(', ')} now serve${r.endpoints.length === 1 ? 's' : ''} ${r.snapshot.name}.`)];
  if (r.pruned.length > 0) lines.push(`Deleted old releases: ${r.pruned.join(', ')}`);
  if (r.tag) lines.push(`Tagged ${r.commit.slice(0, 7)} as ${r.tag}; push it: git push -f origin ${r.tag}`);
  return lines.join('\n');
}

function renderRollback(r: RollbackResult, s: Style): string {
  const lines = [s.ok(`Rolled back '${r.project.name}' (${r.environment}): ${r.endpoints.map((e) => `'${e}'`).join(', ')} now serve${r.endpoints.length === 1 ? 's' : ''} ${r.to.name}.`)];
  lines.push(`The project itself still has what was applied last; to change it too, apply ${r.to.commit.slice(0, 7)} (cgy apply --allow-older).`);
  if (r.tag) lines.push(`Tagged ${r.to.commit.slice(0, 7)} as ${r.tag}; push it: git push -f origin ${r.tag}`);
  return lines.join('\n');
}
