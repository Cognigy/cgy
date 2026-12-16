import { ApiClient } from '../api/client.js';
import { CgyError, ExitCode, UsageError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment } from '../project/config.js';
import { actualState, desiredState } from '../project/state.js';
import { decideActions } from '../project/apply.js';
import { deployedState } from '../project/deployed.js';
import { blockingDrift, detectDrift, renderDriftMarkdown, renderDriftText, settleDeployed, type Drift } from '../project/drift.js';
import { computePlan, hasChanges, renderPlanMarkdown, renderPlanText, type Plan } from '../project/plan.js';
import { checkTrustedRef } from '../project/trusted.js';
import { findProject } from './status.js';

interface PlanOptions {
  format: string;
  detailedExitcode: boolean;
  trustedRef?: string;
}

export interface PlanResult extends Plan {
  environment: string;
  project: { id: string; name: string };
  overridden: string[];
  notManaged: Record<string, number>;
  /** Changes made in the environment since the last deploy (SPEC.md §9). */
  drift: Drift;
}

export const planCommand: CommandRegistrar = (program, context) => {
  program
    .command('plan')
    .description('Show what `cgy apply` would change in an environment, like git diff between your files and Cognigy. Changes nothing.')
    .option('--format <format>', 'text or markdown (use --json for JSON)', 'text')
    .option('--detailed-exitcode', 'exit 4 when there are changes, 3 when applying would undo changes made in Cognigy', false)
    .option('--trusted-ref <ref>', "refuse to run when the environment's baseUrl, apiKey or projectRef differ from cognigy.yaml at this git ref (pull request jobs: the target branch)")
    .action(async (opts: PlanOptions) => {
      if (!['text', 'markdown'].includes(opts.format)) throw new UsageError(`Unknown --format '${opts.format}' (text or markdown)`);
      const { output, options, cwd, env } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const selected = selectEnvironment(config, options.env);
      // Before the key is read: a branch must not decide where it is sent.
      if (opts.trustedRef !== undefined) await checkTrustedRef(config, selected, opts.trustedRef);
      const environment = resolveEnvironment(selected, env);

      // Desired first, so file problems fail before any API call.
      const desired = desiredState(config, environment.name, env);

      const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
      const project = await findProject(api, environment.projectRef);
      output.info(`Comparing the files with '${project.name}' (${environment.name}) …`);
      const actual = await actualState(api, project._id, `plan-${environment.name}`, config.knowledge);

      const plan = computePlan(desired.files, actual.files, { desired: desired.docs, actual: actual.docs });
      const untouched = decideActions(plan, desired.docs, actual.docs, actual.resources).unsupported.map((u) => u.resource);
      const deployedRead = await deployedState(api, project._id, config.root, environment.name, { debug: (m) => output.debug(m), unread: (m) => output.warn(m) });
      const deployed = await settleDeployed(config, environment.name, env, deployedRead, actual);
      const drift = await detectDrift(config, environment.name, env, deployed, actual, plan, untouched);
      const result: PlanResult = { environment: environment.name, project: { id: project._id, name: project.name }, ...plan, overridden: desired.overridden, notManaged: actual.notManaged, drift };
      const heading = `Plan for '${environment.name}' (${project.name})`;
      output.result(result, (r) =>
        opts.format === 'markdown' ? `${renderPlanMarkdown(r, heading)}\n${renderDriftMarkdown(r.drift)}` : `${renderPlanText(r, `${heading}:`, output.style)}\n${renderDriftText(r.drift)}`,
        { plain: opts.format === 'markdown' },
      );

      if (opts.detailedExitcode && blockingDrift(drift).length > 0) {
        throw new CgyError('Applying would undo changes made in Cognigy', ExitCode.Drift, { code: 'plan.drift', silent: true });
      }
      if (opts.detailedExitcode && hasChanges(plan)) {
        // Not an error: tells CI that there is something to apply (SPEC.md §7).
        throw new PlanHasChanges();
      }
    });
};

/** Exit code 4 without an error message. */
export class PlanHasChanges extends CgyError {
  constructor() {
    super('The plan has changes', ExitCode.ChangesPending, { code: 'plan.changes', silent: true });
  }
}
