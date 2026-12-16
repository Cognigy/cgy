import { basename } from 'node:path';
import { ApiClient, ApiError } from '../api/client.js';
import { readDeployRecord, writeDeployRecord, type DeployRecord } from '../api/deploy-record.js';
import { listAll } from '../api/list.js';
import { deletePackageQuietly, importGraph, mergePackage, uploadPackage, type LocaleMapping, type MergeSelection } from '../api/packages.js';
import { createEndpoint, createLocale, deleteEndpoint, readEndpoint, readLocales, updateEndpoint } from '../api/endpoints.js';
import { deleteResource } from '../api/resources.js';
import { CgyError, ConfigError, DriftError, ExitCode, UsageError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import type { Output, Style } from '../output.js';
import type { NormalizedDoc } from '../project/normalize.js';
import { decideActions, type ApplyActions } from '../project/apply.js';
import { endpointBody } from '../project/endpoints.js';
import { buildPackage, zipFiles } from '../project/build.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment, type ProjectConfig } from '../project/config.js';
import { MANAGED_ROOTS } from '../project/files.js';
import { deployedState } from '../project/deployed.js';
import { blockingDrift, detectDrift, renderDriftText, settleDeployed, type DriftedResource } from '../project/drift.js';
import { deployedHead, deployedTag, gitState, haveMergeBase, isAncestor, isShallow, onRemote, tagDeployed, uncommittedPaths, untagDeployed, type DeployedCommit } from '../project/git.js';
import { placeholderNames, resolvePlaceholders } from '../project/placeholders.js';
import { checkReferences } from '../project/references.js';
import { updateProjectSettings } from '../api/settings.js';
import { settingsPatch } from '../project/settings.js';
import { refersTo, resolveStores, storeChanges } from '../project/knowledge.js';
import { createKnowledgeStore, deleteKnowledgeSource, deleteKnowledgeStore, readKnowledgeSources, readKnowledgeStores, updateKnowledgeStore, uploadCtxtSource } from '../api/knowledge.js';
import { slug } from '../project/files.js';
import { computePlan, hasChanges, renderPlanText, type Plan } from '../project/plan.js';
import { actualState, desiredState } from '../project/state.js';
import { findProject } from './status.js';

/**
 * What an apply deploys: the resource folders and the config file in use
 * (cognigy.yaml, or the one given with --config; it is in the project root).
 * Uncommitted changes here mean the deploy is not a commit.
 */
function deployedPaths(config: ProjectConfig): string[] {
  return [...MANAGED_ROOTS, basename(config.path)];
}

interface ApplyOptions {
  verify: boolean;
  discardDrift: boolean;
  allowOlder: boolean;
  deleteEndpoints: boolean;
}

export interface ApplyResult {
  environment: string;
  project: { id: string; name: string };
  plan: Plan;
  imported: number;
  deleted: string[];
  compiledCodeNodes: number;
  credentialsSet: string[];
  credentialsKept: string[];
  /** Endpoints created or updated (deleted ones are in `deleted`). */
  endpointsSaved: string[];
  /** project/settings.yaml was set through the API. */
  /** Locales created in the environment (project/locales). */
  localesCreated: string[];
  settingsSet: boolean;
  /**
   * Managed knowledge stores created or changed, with the sources uploaded and removed. When the
   * apply stopped (the error's `result`), what was done before it stopped.
   */
  knowledge: Array<{
    store: string;
    created: boolean;
    uploaded: string[];
    removed: string[];
    /**
     * Changed sources deleted for their new version whose upload has not finished: gone from the
     * environment. Only in the result of an apply that stopped (#66 A13).
     */
    awaitingUpload?: string[];
  }>;
  unsupported: ApplyActions['unsupported'];
  deployedTag: { tag: string; commit?: string } | { skipped: string; removed?: boolean };
  /**
   * The environment's deploy record after this apply: the commit it holds (null: what is deployed is
   * not a commit) and whether this apply wrote it, or why it was not written.
   */
  deployRecord: { commit: string | null; written: boolean; unpushed?: true } | { skipped: string };
  /**
   * Whether drift was checked before applying, and against which commit. If not: why, and how many
   * resources that exist in the environment this apply overwrites and deletes.
   */
  drift: { checked: true; base: string } | { checked: false; reason: string; overwritten: number; deleted: number };
  /** Changes made in Cognigy that this apply undid (--discard-drift). */
  /** Changes made in Cognigy that this apply undid (--discard-drift). Empty in the result of an apply that stopped. */
  discardedDrift: DriftedResource[];
  /** Changes still left after applying (only with verification). */
  remaining?: Plan;
}

export const applyCommand: CommandRegistrar = (program, context) => {
  program
    .command('apply')
    .description('Make the environment match the project files')
    .option('--no-verify', 'skip the check that nothing is left to apply')
    .option('--discard-drift', 'apply even if it undoes changes made in Cognigy since the last deploy', false)
    .option('--allow-older', 'apply a commit that is older than the deployed one, or does not contain it (a protected environment refuses it otherwise)', false)
    .option('--delete-endpoints', 'in a protected environment: also delete endpoints that are no longer in the files', false)
    .addHelpText('after', '\nShows the plan and needs --yes to make changes. Run `cgy plan` first to review.')
    .action(async (opts: ApplyOptions) => {
      const { output, options, cwd, env } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const envConfig = selectEnvironment(config, options.env);
      const environment = resolveEnvironment(envConfig, env);

      if (environment.protected) {
        const dirty = await uncommittedPaths(config.root, deployedPaths(config));
        if (dirty.length > 0) {
          throw new ConfigError(`'${environment.name}' is protected: commit your changes first, so the deploy is a commit.`, {
            code: 'apply.dirty',
            details: { paths: dirty },
          });
        }
      }

      const desired = desiredState(config, environment.name, env);
      const broken = checkReferences(desired.docs);
      if (broken.length > 0) {
        throw new ConfigError(`References in the files point at resources that do not exist:\n${broken.map((i) => `  - ${i.path}: ${i.message}`).join('\n')}`, {
          code: 'apply.broken_references',
          hint: "Run 'cgy validate' to see all problems.",
          details: { issues: broken },
        });
      }
      const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
      const project = await findProject(api, environment.projectRef);
      // The commit last applied: from the environment's deploy record, or this clone's tag when it has none.
      const deployedRead = await deployedState(api, project._id, config.root, environment.name, { debug: (m) => output.debug(m) });

      output.info(`Comparing the files with '${project.name}' (${environment.name}) …`);
      const actual = await actualState(api, project._id, `apply-${environment.name}`, config.knowledge);
      // The commit the environment is: the record's, or a newer one of this clone's tag whose changes it has.
      // Decided once: the check below, drift and the record all use it.
      const deployed = await settleDeployed(config, environment.name, env, deployedRead, actual);

      // A commit without the deployed one in its history: an old pipeline run that was started
      // again, a stale checkout, or another branch. Applying it takes the deployed changes back,
      // and drift does not see that: the environment still equals the deployed commit.
      const behind = await behindDeployed(config.root, deployed.base);
      if (behind) {
        const head = behind.head.slice(0, 7);
        const deployedAt = behind.deployed.slice(0, 7);
        const fetchHistory = 'git fetch --unshallow, or fetch-depth: 0 in the pipeline';
        // In a shallow clone git cannot tell: the commits between the two may only be cut off.
        const what =
          behind.relation === 'older'
            ? `${head} is older than the commit deployed to '${environment.name}' (${deployedAt}): applying it takes the environment back`
            : behind.shallow
              ? `Cannot tell whether ${head} contains the commit deployed to '${environment.name}' (${deployedAt}): this is a shallow clone, and the history between them is not here`
              : `${head} does not contain the commit deployed to '${environment.name}' (${deployedAt}): applying it takes that commit's changes back`;
        if (environment.protected && !opts.allowOlder) {
          throw new ConfigError(`${what}. Nothing was changed.`, {
            code: behind.relation === 'older' ? 'apply.older_commit' : 'apply.diverged_commit',
            hint:
              behind.relation === 'older'
                ? `Apply the newest commit, or re-run with --allow-older if going back is what you want. To only take customers back, use 'cgy rollback --env ${environment.name}'.`
                : behind.shallow
                  ? `Fetch the history and run again (${fetchHistory}). If ${head} then does not contain ${deployedAt}, merge it into this branch first, or re-run with --allow-older if leaving it out is what you want.`
                  : `Merge ${deployedAt} into this branch first (or apply from the branch that has it), or re-run with --allow-older if leaving it out is what you want.`,
            details: { head: behind.head, deployed: behind.deployed, ...(behind.shallow ? { shallow: true } : {}) },
          });
        }
        output.warn(behind.shallow ? `${what}. If it does not, applying it takes that commit's changes back. To check, fetch the history (${fetchHistory}).` : `${what}.`);
      }

      const plan = computePlan(desired.files, actual.files, { desired: desired.docs, actual: actual.docs });
      const actions = decideActions(plan, desired.docs, actual.docs, actual.resources);
      // Knowledge stores are referred to by name: use this environment's referenceIds (before any change).
      // Stores this apply creates are resolved after they exist: what refers to them is imported last.
      const newStores = new Set(actions.knowledge.map((d) => String(d.doc.name)).filter((n) => !actual.knowledgeStores.some((s) => s.name === n)));
      actions.importDocs = resolveStores(actions.importDocs, actual.knowledgeStores, environment.name, newStores);

      // Changes made in Cognigy since the last deploy that this apply would undo (SPEC.md §9).
      const drift = await detectDrift(config, environment.name, env, deployed, actual, plan, actions.unsupported.map((u) => u.resource));
      const blocking = blockingDrift(drift);
      // Without the deployed commit nothing tells a change made in Cognigy from one made in git.
      const driftSummary: ApplyResult['drift'] = drift.checked ? { checked: true, base: drift.base.commit } : { checked: false, reason: drift.reason, ...unguardedChanges(plan, actions) };
      const blocked = blocking.length > 0 && !opts.discardDrift;
      // Drift that blocks is listed once, in the error below.
      if (drift.checked && drift.resources.length > 0 && !blocked) output.warn(renderDriftText(drift));
      else if (!driftSummary.checked) {
        if (driftSummary.overwritten + driftSummary.deleted === 0) output.debug(renderDriftText(drift));
        else {
          // Not "pull first": without the deployed commit a pull does not merge, it replaces the files with the environment's state.
          // When the environment names a commit this clone lacks, a pull refuses: the commit has to be fetched.
          const advice =
            deployed.record?.commit && !deployed.base
              ? `Fetch the deployed commit and run apply again. If no remote has it, compare with the environment's state on a separate branch: cgy pull --env ${environment.name} --force.`
              : `To see what was changed there: cgy pull --env ${environment.name} on a separate branch (without the deployed commit it replaces the files, it does not merge).`;
          output.warn(
            [
              renderDriftText(drift),
              `  This apply overwrites ${driftSummary.overwritten} and deletes ${driftSummary.deleted} of the resources in '${environment.name}': changes made in Cognigy cannot be told from changes made in git.`,
              `  ${advice}`,
            ].join('\n'),
          );
        }
      }
      if (blocked && drift.checked) {
        const since = `since the deploy of ${drift.base.commit.slice(0, 7)}`;
        const what = `Applying would undo ${blocking.length === 1 ? 'a change' : `${blocking.length} changes`} made in Cognigy ${since}`;
        // The list is for the reader; with --json it is in details.drift, and the message stays one line.
        const list = blocking.map((r) => `  ! ${r.resource}  ${r.change}`).join('\n');
        throw new DriftError(output.json ? `${what}. Nothing was changed.` : `${what}:\n${list}\nNothing was changed.`, {
          code: 'apply.drift',
          hint: `Pull ${blocking.length === 1 ? 'it' : 'them'} into git first (cgy pull --env ${environment.name} on a branch), or re-run with --discard-drift to overwrite ${blocking.length === 1 ? 'it' : 'them'}.`,
          details: { drift: blocking },
        });
      }

      // Customers reach the agents through endpoints, and one that is created again gets a new URL.
      if (environment.protected && actions.endpoints.deletes.length > 0 && !opts.deleteEndpoints) {
        const names = actions.endpoints.deletes.map((d) => `'${d.name}'`).join(', ');
        throw new ConfigError(`'${environment.name}' is protected: applying would delete the endpoint${actions.endpoints.deletes.length === 1 ? '' : 's'} ${names}, and what uses ${actions.endpoints.deletes.length === 1 ? 'its URL' : 'their URLs'} would stop working. Nothing was changed.`, {
          code: 'apply.endpoint_delete',
          hint: `If the folder is missing by mistake, restore it (cgy pull --env ${environment.name} writes it again). To delete on purpose, re-run with --delete-endpoints.`,
          details: { endpoints: actions.endpoints.deletes.map((d) => d.resource) },
        });
      }

      // Credentials for new connections must be available before anything changes.
      const credentials = new Map<string, Record<string, unknown>>();
      for (const c of actions.newConnections) credentials.set(c.key, resolvePlaceholders(c.doc.fields ?? {}, env, `new connection ${c.path}`) as Record<string, unknown>);
      // So are the secrets of new endpoints; existing ones keep a secret whose variable is not set.
      const endpointDocs = [
        ...actions.endpoints.creates.map((doc) => ({ doc, id: undefined as string | undefined, data: resolvePlaceholders(doc.doc, env, `new endpoint ${doc.path}`) })),
        ...actions.endpoints.updates.map(({ doc, id }) => ({ doc, id: id as string | undefined, data: doc.doc })),
      ];

      // Existing connections whose variables are all set get those credentials: a change in the
      // environment that no plan shows (credentials are never compared), so it is listed here.
      const rotation = rotatedCredentials(actions, env);
      const heading = `Plan for '${environment.name}' (${project.name}):`;
      output.print(hasChanges(plan) ? renderPlanText(plan, heading, output.style) : `${heading}\n${rotation.set.size > 0 ? 'No changes to resource files.' : 'Nothing to apply.'}`);
      if (rotation.set.size > 0) {
        output.print(`Credentials to set (their variables are set): ${rotation.paths.join(', ')}`);
      }
      if (!options.yes && (hasChanges(plan) || rotation.set.size > 0)) {
        // With --json the lists above are not printed (warnings go into the document): whether drift was checked,
        // and the credentials (they are in no plan), go into the error.
        throw new UsageError(`Nothing was changed. Re-run with --yes to ${hasChanges(plan) ? 'apply this plan' : 'set these credentials'}.`, {
          code: 'apply.not_confirmed',
          details: { drift: driftSummary, credentialsToSet: rotation.paths },
        });
      }

      const result: ApplyResult = {
        environment: environment.name,
        project: { id: project._id, name: project.name },
        plan,
        imported: 0,
        deleted: [],
        compiledCodeNodes: 0,
        credentialsSet: [],
        credentialsKept: rotation.kept,
        endpointsSaved: [],
        localesCreated: [],
        settingsSet: false,
        knowledge: [],
        unsupported: actions.unsupported,
        // Replaced below; an apply that stops before then reports these.
        deployedTag: { skipped: 'the apply stopped before it was recorded' },
        deployRecord: { skipped: 'the apply stopped before it was recorded' },
        drift: driftSummary,
        // Set once every change is made: an apply that stopped may have undone only some of them.
        discardedDrift: [],
      };
      // With --json, an error from here on carries this result: what was applied before it.
      output.partial(result);

      // New connections first, with their credentials: importing an LLM checks that its
      // connection works, and a package can only carry credentials encrypted for the
      // installation that exported them.
      const newKeys = new Set(actions.newConnections.map((c) => c.key));
      const connectionsFirst = actions.importDocs.filter((d) => newKeys.has(d.key));
      const later = actions.importDocs.filter((d) => !newKeys.has(d.key) && refersTo(d, newStores));
      const rest = actions.importDocs.filter((d) => !newKeys.has(d.key) && !later.includes(d));
      // Missing locales first: an import maps a locale the project lacks onto its primary one.
      for (const l of actions.newLocales) {
        const name = String(l.doc.name);
        output.info(`Creating locale '${name}' …`);
        await createLocale(api, project._id, { name, nluLanguage: String(l.doc.nluLanguage ?? name) });
        result.localesCreated.push(name);
      }
      if (connectionsFirst.length > 0) {
        result.imported += await importDocs(api, project._id, connectionsFirst, actual.cognigyVersion, config.project, output);
        await setCredentials(api, project._id, credentials, result, output);
      }
      if (rest.some((d) => d.type !== 'locale')) {
        result.imported += await importDocs(api, project._id, rest, actual.cognigyVersion, config.project, output);
      }
      const laterKeys = new Set(later.map((d) => d.doc.referenceId));
      const compileNow = actions.compileFlows.filter((f) => !laterKeys.has(f));
      if (compileNow.length > 0) {
        await compileCodeNodes(api, project._id, compileNow, output, () => result.compiledCodeNodes++);
      }
      await setCredentials(api, project._id, rotation.set, result, output);
      // Project settings name LLMs by referenceId: after the imports, so the LLMs exist.
      if (actions.settings) {
        output.info('Setting project/settings.yaml …');
        await updateProjectSettings(api, project._id, settingsPatch(resolvePlaceholders(actions.settings.doc, env, 'project/settings.yaml') as Record<string, unknown>));
        result.settingsSet = true;
      }
      // Knowledge stores need the Knowledge Search model (spike K6): after the settings.
      for (const doc of actions.knowledge) {
        // Filled in step by step, and listed once something changed: an apply that stops in it reports what was done.
        const entry: ApplyResult['knowledge'][number] = { store: String(doc.doc.name), created: false, uploaded: [], removed: [] };
        const list = () => {
          if (!result.knowledge.includes(entry)) result.knowledge.push(entry);
        };
        await syncStore(api, project._id, doc.doc, actual.docs.find((d) => d.key === doc.key)?.doc, output, entry, list);
      }
      if (later.length > 0) {
        const stores = await readKnowledgeStores(api, project._id);
        result.imported += await importDocs(api, project._id, resolveStores([...later, ...rest.filter((d) => d.type === 'locale')], stores, environment.name), actual.cognigyVersion, config.project, output);
        const laterFlows = later.filter((d) => d.type === 'flow' && typeof d.doc.referenceId === 'string').map((d) => String(d.doc.referenceId));
        if (laterFlows.length > 0) await compileCodeNodes(api, project._id, laterFlows, output, () => result.compiledCodeNodes++);
      }
      if (endpointDocs.length > 0) {
        const locales = new Map((await readLocales(api, project._id)).map((l) => [l.name, l.referenceId]));
        for (const e of endpointDocs) {
          output.info(`${e.id ? 'Updating' : 'Creating'} ${e.doc.path.split('/').slice(0, 2).join('/')} …`);
          // A PATCH replaces objects such as `settings` whole: a secret whose variable is not set keeps its current value.
          const data = e.id ? resolvePlaceholders(keepUnsetSecrets(e.data, await readEndpoint(api, e.id), env), env) : e.data;
          const body = endpointBody(data, locales);
          if (e.id) await updateEndpoint(api, e.id, body);
          else await createEndpoint(api, project._id, body);
          result.endpointsSaved.push(e.doc.path.split('/').slice(0, 2).join('/'));
        }
      }
      // Endpoints first: they serve the agents and flows deleted after them.
      for (const d of actions.endpoints.deletes) {
        output.info(`Deleting ${d.resource} …`);
        await deleteEndpoint(api, d.id);
        result.deleted.push(d.resource);
      }
      for (const d of actions.knowledgeDeletes) {
        const store = (await readKnowledgeStores(api, project._id)).find((s) => s.name === d.name);
        if (!store) continue;
        output.info(`Deleting ${d.resource} …`);
        await deleteKnowledgeStore(api, store._id);
        result.deleted.push(d.resource);
      }
      for (const d of actions.deletes) {
        output.info(`Deleting ${d.resource} …`);
        try {
          await deleteResource(api, project._id, d.type, d.id);
        } catch (error) {
          // Already gone (the platform removed it with a resource deleted before it): that is what the files ask for.
          if (error instanceof ApiError && error.status === 404) {
            output.debug(`${d.resource} was already deleted`);
            result.deleted.push(d.resource);
            continue;
          }
          throw new CgyError(`Deleting ${d.resource} failed: ${(error as Error).message}`, ExitCode.Error, {
            code: 'apply.delete_failed',
            hint: d.type === 'largeLanguageModel' ? 'The project default LLM cannot be deleted; make another LLM the default first.' : undefined,
            details: { applied: { imported: result.imported, deleted: result.deleted } },
            cause: error,
          });
        }
        result.deleted.push(d.resource);
      }
      result.discardedDrift = blocking;

      // No resource changes and HEAD does not have the deployed commit (another branch whose files
      // are the same, or an older commit), or a shallow clone cannot tell: the tag stays. Moved, it
      // would make the branch that has the deployed commit look as if it lacks it.
      // The deploy record stays too (below).
      const keepDeployed =
        behind && !hasChanges(plan) && !opts.allowOlder
          ? behind.shallow
            ? `no resource changes, and this shallow clone cannot tell whether ${behind.head.slice(0, 7)} contains the deployed commit ${behind.deployed.slice(0, 7)} (fetch the history: git fetch --unshallow; --allow-older moves it)`
            : `no resource changes, and ${behind.head.slice(0, 7)} does not contain the deployed commit ${behind.deployed.slice(0, 7)} (--allow-older moves it)`
          : undefined;
      // What this apply deployed, when it is a commit: the tag and the deploy record name it.
      const head = await deployedHead(config.root, deployedPaths(config));
      if (keepDeployed) {
        result.deployedTag = { skipped: keepDeployed };
      } else {
        const tag = await tagDeployed(config.root, environment.name, head);
        if (tag.tagged) result.deployedTag = { tag: deployedTag(environment.name), commit: tag.commit };
        else if (hasChanges(plan) && (await untagDeployed(config.root, environment.name))) {
          // The environment no longer matches the tagged commit: without the tag, drift is not checked until the next clean apply.
          result.deployedTag = { skipped: tag.reason ?? 'unknown', removed: true };
        } else result.deployedTag = { skipped: tag.reason ?? 'unknown' };
      }

      if (opts.verify && hasChanges(plan)) {
        output.info('Verifying …');
        const after = await actualState(api, project._id, `verify-${environment.name}`, config.knowledge);
        result.remaining = computePlan(desired.files, after.files, { desired: desired.docs, actual: after.docs });
      }
      if (result.remaining) {
        // Differences that were reported as not applicable up front are not a failure.
        const known = new Set(actions.unsupported.map((u) => u.resource));
        const drop = (list: Plan['creates']) => list.filter((c) => !known.has(c.resource));
        result.remaining = { ...result.remaining, creates: drop(result.remaining.creates), updates: drop(result.remaining.updates), renames: result.remaining.renames.filter((c) => !known.has(c.resource)), deletes: drop(result.remaining.deletes) };
      }

      // The same in the environment, where every clone and pipeline reads it (SPEC.md §9).
      const commit = head.commit ?? null;
      const current = deployed.record ? (deployed.record.commit ?? null) : undefined;
      // The record as last seen: read again before writing, and the tag warning below goes by that.
      let lastRecord = deployed.record;
      if (!head.commit && !hasChanges(plan)) result.deployRecord = { skipped: head.reason ?? 'unknown' };
      else if (current === commit) result.deployRecord = { commit, written: false };
      // Recorded, HEAD would look like the deploy to every clone, and the commit that has the deploy as if it lacked it.
      else if (keepDeployed) result.deployRecord = { skipped: keepDeployed };
      // Without --yes apply writes nothing to the environment (only reached when there is nothing to apply).
      else if (!options.yes) result.deployRecord = { skipped: 'apply writes it only with --yes' };
      // What did not converge is not the deploy of this commit: the record stays, as a pipeline's tag does when apply fails.
      else if (result.remaining && hasChanges(result.remaining)) result.deployRecord = { skipped: 'the environment still differs from the files' };
      else {
        try {
          // Another deploy may have recorded its commit while this one ran (a local apply next to the pipeline):
          // the environment is then that deploy, and writing this commit over it would name the wrong one.
          const now = await readDeployRecord(api, project._id, environment.name);
          if (!sameRecord(deployed.record, now)) {
            lastRecord = now;
            const named = now ? `it now names ${now.commit ? now.commit.slice(0, 7) : 'a deploy that is not a commit'}` : 'it was removed';
            result.deployRecord = { skipped: `the deploy record changed during this apply (${named}): not overwritten` };
            output.warn(
              `The deploy record of '${environment.name}' changed while this apply ran (${named}), probably by another deploy: it is left as it is. Check what '${environment.name}' has now: cgy plan --env ${environment.name}.`,
            );
          } else {
            await writeDeployRecord(api, project._id, environment.name, head.commit, deployed.record?.id);
            result.deployRecord = { commit, written: true };
            // Other clones read the files of this commit: they need it from a remote.
            if (head.commit && (await onRemote(config.root, head.commit)) === false) {
              result.deployRecord.unpushed = true;
              output.warn(
                `${head.commit.slice(0, 7)} is now recorded as the commit deployed to '${environment.name}', and no branch of a remote has it: push it. Without it other clones cannot check drift in '${environment.name}', and their pull has no commit to merge from.`,
              );
            }
          }
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          result.deployRecord = { skipped: error.message };
          output.warn(
            `The deployed commit was not recorded in '${environment.name}': ${error.message}. Other clones and pipelines compare with ${deployed.record ? 'the commit recorded before' : 'their own tag'} until an apply records it: run 'cgy apply --env ${environment.name} --yes' again, or check that the API key may create lexicons (the record is one).`,
          );
        }
      }
      if ('skipped' in result.deployedTag && !keepDeployed) {
        // With a deploy record that names a commit, drift and pull use the record: the tag is not needed for them.
        const recorded = 'commit' in result.deployRecord ? result.deployRecord.commit : lastRecord?.commit;
        output.warn(
          `${deployedTag(environment.name)} not set: ${result.deployedTag.skipped}.${recorded ? '' : ' Until an apply from a clean commit sets it, pull cannot merge (or name who changed what) and drift is not checked.'}`,
        );
      }
      output.result(result, (r) => renderApply(r, output.style));
      if (result.remaining && hasChanges(result.remaining)) {
        throw new CgyError('The environment still differs from the files after applying.', ExitCode.Error, {
          code: 'apply.not_converged',
          hint: "Run 'cgy plan' to see the differences. Either a change needs to be made in Cognigy, or something else changed the environment during the apply (another deploy, or someone in Cognigy): apply again when it is done.",
        });
      }
    });
};

/**
 * HEAD and the deployed commit (from the deploy record, or the tag), when the deployed commit
 * is not in HEAD's history: HEAD is an ancestor of it (`older`), or on another line (`diverged`).
 */
/** The same deploy record: both missing, or the same lexicon naming the same commit. */
function sameRecord(a: DeployRecord | undefined, b: DeployRecord | undefined): boolean {
  return a === undefined || b === undefined ? a === b : a.id === b.id && a.commit === b.commit;
}

async function behindDeployed(root: string, deployed: DeployedCommit | undefined): Promise<{ head: string; deployed: string; relation: 'older' | 'diverged'; shallow: boolean } | undefined> {
  const head = (await gitState(root)).head;
  if (!deployed || !head || head === deployed.commit) return undefined;
  if (await isAncestor(root, deployed.commit, head)) return undefined;
  // An ancestor of the deployed commit is older for certain; only "not in the history" can be a cut-off history.
  if (await isAncestor(root, head, deployed.commit)) return { head, deployed: deployed.commit, relation: 'older', shallow: false };
  // A shallow clone is to blame only when the two lines do not meet in the history that is here: with a
  // merge base, git sees both lines from where they parted (also when an unrelated branch is shallow).
  const shallow = (await isShallow(root)) && !(await haveMergeBase(root, head, deployed.commit));
  return { head, deployed: deployed.commit, relation: 'diverged', shallow };
}

async function importDocs(api: ApiClient, projectId: string, docs: NormalizedDoc[], cognigyVersion: string | undefined, name: string, output: Output): Promise<number> {
  const count = docs.filter((d) => d.type !== 'locale').length;
  output.info(`Importing ${count} resource${count === 1 ? '' : 's'} …`);
  const zip = zipFiles(buildPackage(docs, { name: `cgy-apply-${name}`, cognigyVersion }));
  const packageId = await uploadPackage(api, projectId, zip, 'cgy-apply.zip');
  try {
    const graph = await importGraph(api, projectId, packageId);
    const existingRefs = new Set(graph.project.map((r) => `${r.type}:${r.referenceId}`));
    const selections: MergeSelection[] = graph.package
      .filter((r) => r.type !== 'locale')
      .map((r) => ({
        _id: r._id,
        // Never "re-identify" something that exists: it would import a renamed copy and relink to it.
        identityConflictStrategy: r.referenceId && existingRefs.has(`${r.type}:${r.referenceId}`) ? 'replace' : 're-identify',
      }));
    const projectLocales = graph.project.filter((r) => r.type === 'locale');
    const primary = projectLocales.find((l) => l.isPrimary) ?? projectLocales[0];
    const localeMapping: LocaleMapping[] = graph.package
      .filter((r) => r.type === 'locale')
      .flatMap((l) => {
        const target = projectLocales.find((p) => p.name === l.name) ?? primary;
        return target ? [{ packageLocaleId: l._id, agentLocaleId: target._id }] : [];
      });
    await mergePackage(api, packageId, selections, localeMapping);
    return selections.length;
  } finally {
    await deletePackageQuietly(api, packageId, {});
  }
}

/**
 * Re-saves Code nodes so the platform compiles them; package import does not
 * (ADR 0001 P14, R17). The platform saves code that does not compile and only
 * marks the node (`hasError`): that is an error here, or a deploy would ship a
 * node that fails when the Flow reaches it. `onCompiled` counts each save as it
 * is done, so an apply that stops here reports the nodes saved before.
 */
async function compileCodeNodes(api: ApiClient, projectId: string, flowReferenceIds: string[], output: Output, onCompiled: () => void): Promise<void> {
  const flows = await listAll<{ _id: string; referenceId: string; name?: string }>(api, 'core', '/flows', { projectId });
  let count = 0;
  const failed: Array<{ flow: string; node: string }> = [];
  for (const ref of flowReferenceIds) {
    const flow = flows.find((f) => f.referenceId === ref);
    if (!flow) continue;
    const list = await listAll<{ _id: string; type: string }>(api, 'core', `/flows/${flow._id}/chart/nodes`);
    for (const node of list.filter((n) => n.type === 'code')) {
      const path = `/flows/${flow._id}/chart/nodes/${node._id}`;
      const full = await api.get<CodeNode>('core', path);
      if (typeof full.config?.code !== 'string') continue;
      await api.patch('core', path, { config: { code: full.config.code } });
      count++;
      onCompiled();
      const saved = await api.get<CodeNode>('core', path);
      if (saved.config?.hasError === true) failed.push({ flow: flow.name ?? ref, node: saved.label ?? full.label ?? node._id });
    }
  }
  if (count > 0) output.info(`Compiled ${count} Code node${count > 1 ? 's' : ''}.`);
  if (failed.length > 0) {
    throw new CgyError(`${failed.length === 1 ? 'A Code node does' : `${failed.length} Code nodes do`} not compile: ${failed.map((f) => `'${f.node}' in Flow '${f.flow}'`).join(', ')}. The environment has the new code; the apply stopped here.`, ExitCode.Error, {
      code: 'apply.code_error',
      hint: "Fix the TypeScript in the Flow's code/ folder and apply again.",
      details: { nodes: failed },
    });
  }
}

interface CodeNode {
  label?: string;
  config?: { code?: string; hasError?: boolean };
}

/**
 * Existing connections get new credentials only when every variable they use
 * is set (key rotation); otherwise their working credentials are kept.
 */
function rotatedCredentials(actions: ApplyActions, env: NodeJS.ProcessEnv): { set: Map<string, Record<string, unknown>>; paths: string[]; kept: string[] } {
  const out = { set: new Map<string, Record<string, unknown>>(), paths: [] as string[], kept: [] as string[] };
  for (const c of actions.existingConnections) {
    const vars = placeholderNames(c.doc.fields ?? {});
    if (vars.length > 0 && vars.every((v) => env[v])) {
      out.set.set(c.key, resolvePlaceholders(c.doc.fields ?? {}, env) as Record<string, unknown>);
      out.paths.push(c.path);
    } else out.kept.push(c.path);
  }
  return out;
}

/** Sets connection credentials through the API (a package never carries them). */
async function setCredentials(api: ApiClient, projectId: string, todo: Map<string, Record<string, unknown>>, result: ApplyResult, output: Output): Promise<void> {
  if (todo.size === 0) return;
  const list = await listAll<{ _id: string; referenceId: string }>(api, 'core', '/connections', { projectId });
  for (const [key, fields] of todo) {
    const ref = key.slice(key.indexOf(':') + 1);
    const connection = list.find((c) => c.referenceId === ref);
    if (!connection) throw new CgyError(`Connection ${ref} not found after the import`, ExitCode.Error, { code: 'apply.connection_missing' });
    await api.patch('core', `/connections/${connection._id}`, { fields });
    result.credentialsSet.push(key);
  }
  output.info(`Set credentials for ${todo.size} connection${todo.size > 1 ? 's' : ''}.`);
}

function renderApply(r: ApplyResult, s: Style): string {
  const lines: string[] = [];
  const record = 'commit' in r.deployRecord ? r.deployRecord : undefined;
  // Nothing applied and the record already names the commit: one line says both.
  const saidFirst = !hasChanges(r.plan) && record && !record.written && record.commit ? record.commit : null;
  if (!hasChanges(r.plan)) lines.push(`'${r.environment}' already matches the files${saidFirst ? ` (${saidFirst.slice(0, 7)}, its deployed commit)` : ''}.`);
  else lines.push(`Applied to '${r.project.name}' (${r.environment}): ${r.imported} imported, ${r.deleted.length} deleted, ${r.compiledCodeNodes} Code nodes compiled.`);
  if (r.endpointsSaved.length > 0) lines.push(`Endpoints saved: ${r.endpointsSaved.join(', ')}`);
  if (r.localesCreated.length > 0) lines.push(`Locales created: ${r.localesCreated.join(', ')}`);
  if (r.settingsSet) lines.push('Project settings set (project/settings.yaml).');
  for (const k of r.knowledge) {
    const parts = [...(k.uploaded.length > 0 ? [`${k.uploaded.length} source${k.uploaded.length === 1 ? '' : 's'} uploaded`] : []), ...(k.removed.length > 0 ? [`${k.removed.length} removed`] : [])];
    lines.push(`Knowledge store '${k.store}' ${k.created ? 'created' : 'updated'}${parts.length > 0 ? `: ${parts.join(', ')}` : ''}.`);
  }
  if (r.credentialsSet.length > 0) lines.push(`Credentials set: ${r.credentialsSet.join(', ')}`);
  // Kept is the normal case: worth a line only next to credentials that were set (a rotation that missed some).
  if (r.credentialsKept.length > 0 && r.credentialsSet.length > 0) lines.push(`Credentials kept (variables not set): ${r.credentialsKept.join(', ')}`);
  for (const u of r.unsupported) lines.push(`Not applied: ${u.resource} — ${u.reason}`);
  if (!r.drift.checked && r.drift.overwritten + r.drift.deleted > 0) lines.push(`Drift was not checked before this apply: ${r.drift.reason}.`);
  if (r.discardedDrift.length > 0) lines.push(s.warn(`Undid changes made in Cognigy: ${r.discardedDrift.map((d) => d.resource).join(', ')}.`));
  if ('removed' in r.deployedTag && r.deployedTag.removed) lines.push(`Deployed tag removed: ${r.deployedTag.skipped}. Drift is not checked until the next apply from a clean commit.`);
  else if ('skipped' in r.deployedTag) lines.push(`Deployed tag not moved: ${r.deployedTag.skipped}.`);
  // The pushed tag keeps the deployed commit on the remote, also when its branch is deleted: other clones read the commit's files.
  else lines.push(`Tagged ${r.deployedTag.commit?.slice(0, 7)} as ${r.deployedTag.tag}; push it: git push -f origin ${r.deployedTag.tag}`);
  if (!record) {
    if ('skipped' in r.deployRecord && ('tag' in r.deployedTag || ('removed' in r.deployedTag && r.deployedTag.removed))) lines.push(s.warn(`Deploy record of '${r.environment}' not written: ${r.deployRecord.skipped}.`));
  } else if (saidFirst) {
    // Said in the first line.
  } else if (record.written) {
    lines.push(record.commit ? `Recorded ${record.commit.slice(0, 7)} in '${r.environment}' as its deployed commit.` : `Recorded in '${r.environment}' that what is deployed is not a commit.`);
  } else {
    // Not written because it already says this (an apply of the same commit, with --discard-drift for example).
    lines.push(record.commit ? `'${r.environment}' already records ${record.commit.slice(0, 7)} as its deployed commit.` : `'${r.environment}' already records that what is deployed is not a commit.`);
  }
  if (r.remaining) {
    lines.push(hasChanges(r.remaining) ? s.fail(renderPlanText(r.remaining, 'Still different after applying:', s)) : s.ok('Verified: the environment now matches the files.'));
  }
  return lines.join('\n');
}

/**
 * Resources in the environment that this apply changes or deletes (what it cannot make is left out).
 * Deletes are counted from the actions: a planned delete is not always made (the resource is still
 * in the files, in another folder).
 */
function unguardedChanges(plan: Plan, actions: ApplyActions): { overwritten: number; deleted: number } {
  const untouched = new Set(actions.unsupported.map((u) => u.resource));
  const count = (list: Array<{ resource: string }>) => list.filter((c) => !untouched.has(c.resource)).length;
  const deleted = new Set([...actions.deletes, ...actions.endpoints.deletes, ...actions.knowledgeDeletes].map((d) => d.resource));
  return { overwritten: count(plan.updates) + count(plan.renames), deleted: deleted.size };
}

/** Where a placeholder's variable is not set, the endpoint's current value instead. */
function keepUnsetSecrets(value: Record<string, unknown>, current: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const now = current[k];
    if (typeof v === 'string' && placeholderNames(v).some((n) => !env[n])) {
      if (now !== undefined) out[k] = now;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = keepUnsetSecrets(v as Record<string, unknown>, now && typeof now === 'object' && !Array.isArray(now) ? (now as Record<string, unknown>) : {}, env);
    } else out[k] = v;
  }
  return out;
}

/**
 * Makes a managed knowledge store match git: creates it, sets its settings,
 * deletes sources git does not have, and uploads each new or changed source as
 * CTXT (a changed one is deleted first). The platform chunks and embeds them.
 * Each step is recorded in `done` as it completes; `list` puts the store in the
 * result once something was changed in it (and at the end).
 */
async function syncStore(api: ApiClient, projectId: string, desired: Record<string, unknown>, actual: Record<string, unknown> | undefined, output: Output, done: ApplyResult['knowledge'][number], list: () => void): Promise<void> {
  const name = String(desired.name);
  const changes = storeChanges(desired, actual);
  let store = (await readKnowledgeStores(api, projectId)).find((s) => s.name === name);
  if (!store) {
    output.info(`Creating knowledge store '${name}' …`);
    store = await createKnowledgeStore(api, projectId, { name, ...(typeof desired.description === 'string' ? { description: desired.description } : {}), ...(typeof desired.language === 'string' ? { language: desired.language } : {}) });
    done.created = true;
    list();
  } else if (Object.keys(changes.settings).length > 0) {
    await updateKnowledgeStore(api, store._id, changes.settings);
    list();
  }
  const existing = await readKnowledgeSources(api, store._id);
  for (const source of changes.remove) {
    for (const so of existing.filter((x) => x.name === source)) await deleteKnowledgeSource(api, store._id, so._id);
    done.removed.push(source);
    list();
  }
  // A changed source is deleted, then uploaded again (#66 A13): until its upload is done it is in `awaitingUpload`.
  for (const source of changes.upload.map((u) => u.name)) {
    const old = existing.filter((x) => x.name === source);
    for (const so of old) await deleteKnowledgeSource(api, store._id, so._id);
    if (old.length > 0) {
      (done.awaitingUpload ??= []).push(source);
      list();
    }
  }
  for (const u of changes.upload) {
    output.info(`Uploading '${name}' / '${u.name}' …`);
    await uploadCtxtSource(api, store._id, { name: u.name, ...(u.description ? { description: u.description } : {}), ctxt: u.content, fileName: `${slug(u.name, 'source')}.ctxt` });
    done.uploaded.push(u.name);
    if (done.awaitingUpload) {
      done.awaitingUpload = done.awaitingUpload.filter((n) => n !== u.name);
      if (done.awaitingUpload.length === 0) delete done.awaitingUpload;
    }
    list();
  }
  list();
}
