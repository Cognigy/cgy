import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiClient } from '../api/client.js';
import { readLocales } from '../api/endpoints.js';
import { listSnapshots } from '../api/snapshots.js';
import { FINISHED, createScenario, deleteScenario, listScenarios, readBatch, readRuns, scheduleRuns, type Run } from '../api/simulator.js';
import { CgyError, ConfigError, ExitCode, UsageError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import type { Style } from '../output.js';
import { findConfig, loadConfig, resolveEnvironment, selectEnvironment } from '../project/config.js';
import { gitState } from '../project/git.js';
import { junitXml } from '../project/junit.js';
import { currentRelease, movedFrom, releaseScope, releasesOf } from '../project/release.js';
import { readScenarios, scenarioAgent, scenarioDefinition, simulatorName, simulatorPrefix, type Scenario } from '../project/scenarios.js';
import { desiredState } from '../project/state.js';
import { targets } from './release.js';
import { findProject } from './status.js';

interface TestOptions {
  scenario: string[];
  junit?: string;
  timeout: string;
  candidate: boolean;
}

export interface ScenarioResult {
  name: string;
  path: string;
  /** Runs that must succeed (scenario `pass` × runs, rounded up). */
  required: number;
  succeeded: number;
  runs: Run[];
  passed: boolean;
  /** The batch did not finish in time, or ended without results. */
  error?: string;
}

export interface TestResult {
  environment: string;
  project: { id: string; name: string };
  commit?: string;
  /** `--candidate`: the release the runs used, the one the candidate endpoints serve. */
  release?: { name: string; commit: string };
  scenarios: ScenarioResult[];
  passed: boolean;
}

const collect = (value: string, previous: string[]) => [...previous, value];

export const testCommand: CommandRegistrar = (program, context) => {
  program
    .command('test')
    .description('Run the Simulator scenarios in tests/scenarios against the environment; exit 5 when one fails')
    .option('--scenario <name>', 'run only this scenario (repeatable)', collect, [])
    .option('--junit <file>', 'also write the results as JUnit XML')
    .option('--timeout <minutes>', 'how long to wait for the runs', '15')
    .option('--candidate', 'run against the release the candidate endpoints serve (release.candidate), not the project', false)
    .action(async (opts: TestOptions) => {
      const { output, options, cwd, env } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const environment = resolveEnvironment(selectEnvironment(config, options.env), env);
      const timeoutMs = Number(opts.timeout) * 60_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError('--timeout must be a number of minutes');

      // Offline checks first: the scenarios and the agents they run against.
      const read = readScenarios(config.root);
      const issues = [...read.issues];
      let scenarios = read.scenarios;
      if (opts.scenario.length > 0) {
        const unknown = opts.scenario.filter((n) => !scenarios.some((s) => s.name === n));
        if (unknown.length > 0) throw new UsageError(`Unknown scenario: ${unknown.join(', ')} (in tests/scenarios: ${scenarios.map((s) => s.name).join(', ')})`);
        scenarios = scenarios.filter((s) => opts.scenario.includes(s.name));
      }
      const docs = desiredState(config, environment.name, env).docs;
      const agents = new Map<Scenario, Record<string, unknown>>();
      for (const s of scenarios) {
        const agent = scenarioAgent(s, docs);
        if ('message' in agent) issues.push(agent);
        else agents.set(s, agent.doc);
      }
      if (issues.length > 0) {
        throw new ConfigError(`Scenarios are not valid:\n${issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n')}`, { code: 'test.invalid', details: { issues } });
      }
      if (scenarios.length === 0) throw new ConfigError('No scenarios to run: add them to tests/scenarios/<name>.yaml', { code: 'test.none' });

      const api = new ApiClient({ baseUrl: environment.baseUrl, apiKey: environment.apiKey, environment: environment.name, debug: (m) => output.debug(m) });
      const project = await findProject(api, environment.projectRef);
      const locales = await readLocales(api, project._id);
      const commit = (await gitState(config.root)).head;
      // The runs use the project, or with --candidate the release snapshot the candidate endpoints serve.
      let entrypoint = project._id;
      let release: TestResult['release'];
      if (opts.candidate) {
        if (!environment.release.candidate?.length) {
          throw new ConfigError(`'${environment.name}' has no candidate endpoints`, { code: 'test.no_candidate', hint: `List them in cognigy.yaml: environments.${environment.name}.release.candidate.` });
        }
        const scope = releaseScope(await targets(api, project._id), environment.release, environment.name);
        const staged = currentRelease(scope.candidate, releasesOf(await listSnapshots(api, project._id), environment.name, movedFrom(config.environments, environment.name)), environment.name);
        if (!staged) {
          throw new CgyError(`The candidate endpoints of '${environment.name}' do not serve a release`, ExitCode.Error, { code: 'test.nothing_staged', hint: `Run 'cgy release --env ${environment.name}' first.` });
        }
        entrypoint = staged._id;
        release = { name: staged.name, commit: staged.commit };
        output.info(`Testing the candidate ${staged.name} …`);
        if (commit && commit !== staged.commit) output.warn(`the scenarios and agents are read from ${commit.slice(0, 7)}, the candidate is ${staged.commit.slice(0, 7)}`);
      }
      const existing = await listScenarios(api, project._id);

      // Start every scenario's runs, then wait for all of them.
      const started: Array<{ scenario: Scenario; id: string; batch: string }> = [];
      for (const s of scenarios) {
        const agent = agents.get(s) as Record<string, unknown>;
        const name = simulatorName(s);
        let target = existing.find((x) => x.name === name);
        if (!target) {
          output.info(`Creating scenario '${s.name}' in the Simulator …`);
          target = await createScenario(api, project._id, name, scenarioDefinition(s));
        }
        // Earlier versions of this scenario (another definition): not needed any more.
        for (const old of existing.filter((x) => x.name.startsWith(simulatorPrefix(s)) && x.name !== name && /\([0-9a-f]{8}\)$/.test(x.name))) {
          await deleteScenario(api, project._id, old.id).catch((e: Error) => output.debug(`could not delete ${old.name}: ${e.message}`));
        }
        const localized = Array.isArray(agent.localizedData) ? (agent.localizedData[0] as Record<string, unknown> | undefined) : undefined;
        const localeName = String(localized?.localeReferenceId ?? '').replace(/^localeRef:/, '');
        const locale = locales.find((l) => l.name === localeName) ?? locales[0];
        if (!locale) throw new CgyError(`'${environment.name}' has no locale`, ExitCode.Error, { code: 'test.no_locale' });
        output.info(`Running '${s.name}' ${s.runs} time${s.runs === 1 ? '' : 's'} …`);
        const label = release ? `${release.commit.slice(0, 7)} candidate` : commit ? commit.slice(0, 7) : '';
        const batch = await scheduleRuns(api, project._id, target.id, `cgy test ${environment.name}${label ? ` ${label}` : ''}`, s.runs, {
          agentReferenceId: String(agent.referenceId),
          entrypoint,
          largeLanguageModelReferenceId: String(agent.largeLanguageModelReferenceId),
          localeReferenceId: locale.referenceId,
        });
        started.push({ scenario: s, id: target.id, batch });
      }

      const deadline = Date.now() + timeoutMs;
      const results: ScenarioResult[] = [];
      for (const { scenario: s, id, batch } of started) {
        let status = '';
        while (Date.now() < deadline) {
          status = (await readBatch(api, project._id, id, batch)).status.toUpperCase();
          if (FINISHED.has(status)) break;
          await delay(5000);
        }
        const required = Math.ceil(s.pass * s.runs);
        const runs = FINISHED.has(status) ? await readRuns(api, project._id, id, batch) : [];
        const succeeded = runs.filter((r) => r.success).length;
        const error = !FINISHED.has(status) ? `did not finish within ${opts.timeout} minutes (${status || 'no status'})` : runs.length === 0 ? `ended ${status} without results` : undefined;
        results.push({ name: s.name, path: s.path, required, succeeded, runs, passed: !error && succeeded >= required, ...(error ? { error } : {}) });
      }

      const result: TestResult = {
        environment: environment.name,
        project: { id: project._id, name: project.name },
        ...(commit ? { commit } : {}),
        ...(release ? { release } : {}),
        scenarios: results,
        passed: results.every((r) => r.passed),
      };
      if (opts.junit) {
        const cases = results.flatMap((r) =>
          r.error
            ? [{ suite: r.name, name: r.name, failure: r.error }]
            : r.runs.map((run) => ({
                suite: r.name,
                name: `${r.name} #${run.sequence}`,
                ...(run.success ? {} : { failure: [run.summary ?? 'failed', ...run.criteria.filter((c) => !c.achieved).map((c) => `${c.name}: ${c.reason}`)].join('\n') }),
              })),
        );
        writeFileSync(resolve(cwd, opts.junit), junitXml(`cgy test ${environment.name}`, cases));
      }
      output.result(result, (r) => renderTest(r, output.style));
      if (!result.passed) {
        throw new CgyError(`${results.filter((r) => !r.passed).length} of ${results.length} scenarios failed`, ExitCode.TestsFailed, { code: 'test.failed', silent: true });
      }
    });
};

function renderTest(r: TestResult, s: Style): string {
  const lines = [`Simulator results for '${r.project.name}' (${r.environment})${r.release ? `, candidate ${r.release.name}` : ''}:`];
  for (const sc of r.scenarios) {
    const counts = `${sc.succeeded}/${sc.runs.length} runs succeeded, ${sc.required} needed`;
    if (sc.error) lines.push(s.fail(`${sc.name}: ${sc.error}`));
    else lines.push(sc.passed ? s.ok(`${sc.name}: ${counts}`) : s.fail(`${sc.name}: ${counts}`));
    for (const run of sc.runs.filter((x) => !x.success)) {
      for (const c of run.criteria.filter((x) => !x.achieved)) lines.push(`    run ${run.sequence}, ${c.name}: ${c.reason}`);
    }
  }
  lines.push(r.passed ? `All ${r.scenarios.length} scenarios passed.` : `${r.scenarios.filter((x) => !x.passed).length} of ${r.scenarios.length} scenarios failed.`);
  return lines.join('\n');
}
