import { ApiClient } from '../api/client.js';
import { deleteKnowledgeStore, knowledgeSearchModel, readKnowledgeSources, readKnowledgeStores } from '../api/knowledge.js';
import { deletePackageQuietly, exportPackage, importGraph, mergePackage, uploadPackage } from '../api/packages.js';
import { zipFiles } from '../project/build.js';
import { CgyError, ExitCode, UsageError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import type { Style } from '../output.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment } from '../project/config.js';
import { checkModels, chunkModels, copyAction, differences, storeFiles, storeNamed, type CopyAction, type CopySummary } from '../project/knowledge-copy.js';
import { findProject } from './status.js';

export interface KnowledgeCopyResult {
  store: string;
  from: { environment: string; project: string };
  to: { environment: string; project: string };
  action: CopyAction['kind'];
  sources: CopySummary['sources'];
  /** The target store that was replaced, with what it had. */
  replaced?: { referenceId: string; sources: CopySummary['sources'] };
  /**
   * Steps done so far. An error after `--yes` carries the result with these: whether the store
   * made in the target was deleted (replace-other) and whether the import went through.
   */
  done: { targetDeleted: boolean; imported: boolean };
  copied: boolean;
}

export const knowledgeCommand: CommandRegistrar = (program, context) => {
  const knowledge = program.command('knowledge').description('Knowledge AI stores that are not managed in git');

  knowledge
    .command('copy <store>')
    .description('Copy a knowledge store from one environment to another (all sources, chunks and embeddings); the target store becomes an exact copy')
    .requiredOption('--from <env>', 'environment to copy from')
    .requiredOption('--to <env>', 'environment to copy to')
    .addHelpText('after', '\nShows what it would replace and needs --yes to change anything. Both environments must use the same embedding model.')
    .action(async (name: string, opts: { from: string; to: string }) => {
      const { output, options, cwd, env } = context();
      if (opts.from === opts.to) throw new UsageError('--from and --to are the same environment');
      const config = loadConfig(findConfig(cwd, options.config));
      const connect = async (envName: string) => {
        const environment = resolveEnvironment(selectEnvironment(config, envName), env);
        const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
        return { environment, api, project: await findProject(api, environment.projectRef) };
      };
      const from = await connect(opts.from);
      const to = await connect(opts.to);

      const store = storeNamed(await readKnowledgeStores(from.api, from.project._id), name, from.environment.name);
      const raw = await readKnowledgeSources(from.api, store._id);
      const sources = raw.map(({ name: n, type, chunkCount }) => ({ name: n, type, chunkCount }));
      const busy = raw.filter((s) => s.status === 'ingesting' || s.status === 'queued');
      if (busy.length > 0) throw new CgyError(`Sources of '${name}' are still being ingested: ${busy.map((s) => s.name).join(', ')}`, ExitCode.Error, { code: 'knowledge.not_ready' });

      const action = copyAction(store, await readKnowledgeStores(to.api, to.project._id), to.environment.name);
      output.info(`Exporting '${name}' from '${from.project.name}' (${from.environment.name}) …`);
      const files = storeFiles(await exportPackage(from.api, from.project._id, [store._id], { name: `cgy-knowledge-${from.environment.name}` }));
      checkModels(chunkModels(files), await knowledgeSearchModel(to.api, to.project._id), to.environment.name);

      const result: KnowledgeCopyResult = {
        store: name,
        from: { environment: from.environment.name, project: from.project.name },
        to: { environment: to.environment.name, project: to.project.name },
        action: action.kind,
        sources,
        done: { targetDeleted: false, imported: false },
        copied: false,
      };
      if (action.kind !== 'create') {
        const had = await readKnowledgeSources(to.api, action.target._id);
        result.replaced = { referenceId: action.target.referenceId, sources: had.map(({ name: n, type, chunkCount }) => ({ name: n, type, chunkCount })) };
      }
      output.info(renderPlan(result));
      if (!options.yes) throw new UsageError('Nothing was changed. Re-run with --yes to copy.', { code: 'knowledge.not_confirmed' });
      // With --json, an error from here on carries this result: `done` says which steps went through.
      output.partial(result);

      // A store of that name made in the target has another referenceId: the copy would be a second one.
      if (action.kind === 'replace-other') {
        output.info(`Deleting the store '${name}' in '${to.environment.name}' (it was made there) …`);
        await deleteKnowledgeStore(to.api, action.target._id);
        result.done.targetDeleted = true;
      }
      output.info(`Importing into '${to.project.name}' (${to.environment.name}) …`);
      const packageId = await uploadPackage(to.api, to.project._id, zipFiles(files), 'cgy-knowledge.zip');
      try {
        const graph = await importGraph(to.api, to.project._id, packageId);
        const existing = new Set(graph.project.map((r) => `${r.type}:${r.referenceId}`));
        await mergePackage(
          to.api,
          packageId,
          graph.package.map((r) => ({ _id: r._id, identityConflictStrategy: r.referenceId && existing.has(`${r.type}:${r.referenceId}`) ? 'replace' : 're-identify' })),
          [],
        );
        result.done.imported = true;
      } finally {
        await deletePackageQuietly(to.api, packageId, {});
      }

      const copy = storeNamed(await readKnowledgeStores(to.api, to.project._id), name, to.environment.name);
      const now = (await readKnowledgeSources(to.api, copy._id)).map(({ name: n, type, chunkCount }) => ({ name: n, type, chunkCount }));
      const diff = differences(sources, now);
      if (diff.length > 0) {
        throw new CgyError(`The copy in '${to.environment.name}' differs from the source:\n${diff.map((d) => `  ${d}`).join('\n')}`, ExitCode.Error, { code: 'knowledge.copy_differs', details: { differences: diff } });
      }
      result.copied = true;
      output.result(result, (r) => renderResult(r, output.style));
    });
};

const count = (sources: CopySummary['sources']) => `${sources.length} source${sources.length === 1 ? '' : 's'}, ${sources.reduce((n, s) => n + s.chunkCount, 0)} chunks`;

function renderPlan(r: KnowledgeCopyResult): string {
  const lines = [`Copy '${r.store}' from '${r.from.project}' (${r.from.environment}) to '${r.to.project}' (${r.to.environment}): ${count(r.sources)}.`];
  for (const s of r.sources) lines.push(`  + ${s.name}  (${s.type}, ${s.chunkCount} chunks)`);
  if (r.action === 'replace' && r.replaced) lines.push(`Replaces the store in '${r.to.environment}' and everything in it (${count(r.replaced.sources)}).`);
  if (r.action === 'replace-other' && r.replaced) lines.push(`Deletes the store '${r.store}' that was made in '${r.to.environment}' (${count(r.replaced.sources)}), then copies.`);
  return lines.join('\n');
}

function renderResult(r: KnowledgeCopyResult, s: Style): string {
  return s.ok(`Copied '${r.store}' to '${r.to.project}' (${r.to.environment}): ${count(r.sources)}, verified.`);
}
