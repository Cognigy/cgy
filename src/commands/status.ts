import { ApiClient, ApiError, isObjectId } from '../api/client.js';
import { ConfigError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment, type ProjectConfig, type ResolvedEnvironment } from '../project/config.js';
import { deployedState, type DeployedNotes, type DeployedState, type SettledDeployed } from '../project/deployed.js';
import { detectDrift, settleDeployed } from '../project/drift.js';
import { actualState } from '../project/state.js';
import { readEndpoints } from '../api/endpoints.js';
import { listSnapshots } from '../api/snapshots.js';
import { gitState, type DeployedCommit, type GitState } from '../project/git.js';
import { movedFrom, releaseScope, releasesOf, serving, type Serving } from '../project/release.js';

export interface StatusResult {
  environment: string;
  protected: boolean;
  baseUrl: string;
  project: { id: string; name: string };
  agentsApi: 'available' | 'unavailable';
  /** The deployed commit, when this clone has it. */
  deployed: DeployedCommit | null;
  /** The environment's deploy record, if it has one: the commit it names (null: what is deployed is not a commit). This clone may not have that commit. */
  deployRecord: { commit: string | null } | null;
  git: GitState;
  /** What the customer endpoints serve, and the candidate endpoints when `release.candidate` is set. */
  release: { customers: Serving; candidate?: Serving } | { error: string };
  /** Resources changed in the environment since the deploy (SPEC.md §9), or why that was not checked. */
  drift: { checked: true; resources: Array<{ resource: string; change: string }> } | { checked: false; reason: string };
}

interface ProjectSummary {
  _id: string;
  name: string;
}

export const statusCommand: CommandRegistrar = (program, context) => {
  program
    .command('status')
    .description('Show the environment: project, deployed commit and git state')
    .action(async () => {
      const { output, options, cwd, env } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const environment = resolveEnvironment(selectEnvironment(config, options.env), env);
      const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
      output.info(`Checking '${environment.name}' at ${environment.baseUrl} ...`);
      // status only reads: a deploy record that cannot be read is a warning, and the clone's tag is shown.
      const result = await status(api, environment, config, env, { debug: (m) => output.debug(m), unread: (m) => output.warn(m) });
      output.result(result, renderStatus);
    });
};

export async function status(api: ApiClient, environment: ResolvedEnvironment, config: ProjectConfig, processEnv: NodeJS.ProcessEnv, notes: DeployedNotes = {}): Promise<StatusResult> {
  const root = config.root;
  const project = await findProject(api, environment.projectRef);
  const [agentsApi, deployed, git, release] = await Promise.all([
    agentsApiAvailable(api, project._id),
    deployedState(api, project._id, root, environment.name, notes),
    gitState(root),
    releaseStatus(api, environment, project._id, movedFrom(config.environments, environment.name)),
  ]);
  // The deployed commit and drift both come from reading the environment: the record's commit, or a newer one of this
  // clone's tag whose changes the environment has (settleDeployed).
  const checked = deployed.base ? await driftStatus(api, environment, config, processEnv, project._id, deployed) : undefined;
  const base = checked?.deployed?.base ?? deployed.base;
  return {
    environment: environment.name,
    protected: environment.protected,
    baseUrl: environment.baseUrl,
    project: { id: project._id, name: project.name },
    agentsApi,
    deployed: base ?? null,
    deployRecord: deployed.record ? { commit: deployed.record.commit ?? null } : null,
    git,
    release,
    drift: checked?.drift ?? { checked: false, reason: deployed.reason ?? 'the deployed commit is not known' },
  };
}

/** Like `plan`: the environment now against the deployed commit. Never fails status. */
async function driftStatus(
  api: ApiClient,
  environment: ResolvedEnvironment,
  config: ProjectConfig,
  processEnv: NodeJS.ProcessEnv,
  projectId: string,
  read: DeployedState,
): Promise<{ drift: StatusResult['drift']; deployed?: SettledDeployed }> {
  try {
    const actual = await actualState(api, projectId, `status-${environment.name}`, config.knowledge);
    const deployed = await settleDeployed(config, environment.name, processEnv, read, actual);
    const drift = await detectDrift(config, environment.name, processEnv, deployed, actual, { creates: [], updates: [], renames: [], deletes: [], unchanged: 0 });
    if (!drift.checked) return { drift, deployed };
    return { drift: { checked: true, resources: drift.resources.map((r) => ({ resource: r.resource, change: r.change })) }, deployed };
  } catch (error) {
    return { drift: { checked: false, reason: `could not read the environment: ${(error as Error).message}` } };
  }
}

async function releaseStatus(api: ApiClient, environment: ResolvedEnvironment, projectId: string, moved: string[]): Promise<StatusResult['release']> {
  try {
    const endpoints = (await readEndpoints(api, projectId)).map((e) => ({ _id: String(e._id), name: String(e.name), entrypoint: String(e.entrypoint ?? ''), overrideSnapshotConnections: e.overrideSnapshotConnections === true }));
    const releases = releasesOf(await listSnapshots(api, projectId), environment.name, moved);
    if (endpoints.length === 0) return { customers: { kind: 'none' } };
    const scope = releaseScope(endpoints, environment.release, environment.name);
    return { customers: serving(scope.customer, releases, projectId), ...(scope.candidate.length > 0 ? { candidate: serving(scope.candidate, releases, projectId) } : {}) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function describe(s: Serving): string {
  switch (s.kind) {
    case 'release':
      return `${s.commit.slice(0, 7)} (${s.name})`;
    case 'project':
      return 'the live project (no release)';
    case 'snapshot':
      return `snapshot ${s.id} (not a cgy release)`;
    case 'mixed':
      return `different versions: ${s.endpoints.map((e) => `${e.name} → ${e.serves}`).join(', ')}`;
    case 'none':
      return 'no endpoints';
  }
}

/** projectRef is a project ID, or a project name that must match exactly one project. */
export async function findProject(api: ApiClient, projectRef: string): Promise<ProjectSummary> {
  if (isObjectId(projectRef)) {
    try {
      const p = await api.cognigy.readProject({ projectId: projectRef });
      return { _id: String(p._id), name: p.name };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
        throw new ConfigError(`Project ${projectRef} not found`, { code: 'project.not_found', hint: 'Check projectRef in cognigy.yaml.' });
      }
      throw error;
    }
  }
  const page = await api.cognigy.indexProjects({ filter: projectRef, limit: 100 });
  const matches = page.items.filter((p) => p.name === projectRef).map((p) => ({ _id: String(p._id), name: p.name }));
  if (matches.length === 0) {
    throw new ConfigError(`No project named '${projectRef}'`, { code: 'project.not_found', hint: 'Check projectRef in cognigy.yaml, or use the project ID.' });
  }
  if (matches.length > 1) {
    throw new ConfigError(`${matches.length} projects are named '${projectRef}'`, {
      code: 'project.ambiguous',
      hint: `Use the project ID in cognigy.yaml instead: ${matches.map((p) => p._id).join(', ')}`,
    });
  }
  return matches[0] as ProjectSummary;
}

/** Whether this environment offers the Agents API (current agent model). */
async function agentsApiAvailable(api: ApiClient, projectId: string): Promise<'available' | 'unavailable'> {
  try {
    await api.cognigy.indexAgents({ projectId, limit: 1 });
    return 'available';
  } catch (error) {
    // A cluster or organisation without the service answers 403 or 404 (see the plugin's capability probe).
    if (error instanceof ApiError && [403, 404].includes(error.status)) return 'unavailable';
    throw error;
  }
}

function renderStatus(r: StatusResult): string {
  // Why a commit is not known is in the Drift line.
  const deployed = r.deployed
    ? `${r.deployed.commit.slice(0, 7)} ${r.deployed.subject} (${shortDate(r.deployed.date)})${r.deployed.source !== 'tag' ? '' : r.deployRecord?.commit && r.deployRecord.commit !== r.deployed.commit ? `, by this clone's ${r.deployed.tag} tag: the deploy record names ${r.deployRecord.commit.slice(0, 7)}, and the environment has this commit's changes` : `, by this clone's ${r.deployed.tag} tag, not by a deploy record in the environment`}`
    : r.deployRecord?.commit
      ? `${r.deployRecord.commit.slice(0, 7)} (recorded in the environment; not in this clone)`
      : r.deployRecord
        ? 'not a commit (recorded in the environment)'
        : 'no commit known';
  const where = r.git.branch ?? 'detached HEAD';
  const git = !r.git.repository
    ? 'not a git repository'
    : `${r.git.head ? `${where} @ ${r.git.head.slice(0, 7)}` : `${where}, no commits yet`}${r.git.dirty ? ', uncommitted changes' : ''}`;
  return [
    `Environment  ${r.environment}${r.protected ? ' (protected)' : ''}`,
    `API          ${r.baseUrl}`,
    `Project      ${r.project.name} (${r.project.id})`,
    `Agents API   ${r.agentsApi === 'available' ? 'available' : "unavailable: the installation answers 403 or 404 for the AI Agents API"}`,
    `Deployed     ${deployed}`,
    `Git          ${git}`,
    ...('error' in r.release
      ? [`Release      not checked: ${r.release.error}`]
      : [`Release      ${describe(r.release.customers)}`, ...(r.release.candidate ? [`Candidate    ${describe(r.release.candidate)}`] : [])]),
    `Drift        ${!r.drift.checked ? `not checked: ${r.drift.reason}` : r.drift.resources.length === 0 ? 'none: the environment is the deployed commit' : `${r.drift.resources.length} changed in Cognigy since the deploy: ${r.drift.resources.map((d) => `${d.resource} (${d.change})`).join(', ')}. Pull them into git (cgy pull) or undo them (cgy apply --discard-drift).`}`,
  ].join('\n');
}

/**
 * A commit date to the minute, with its offset: `2026-12-14 17:10 +01:00`. The date is the committer's local
 * time (`%cI`), so without the offset it is ambiguous. Anything that is not an ISO date stays as it is.
 */
function shortDate(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(iso);
  if (!m) return iso;
  return `${m[1]} ${m[2]}${m[3] ? ` ${m[3] === 'Z' ? '+00:00' : m[3]}` : ''}`;
}
