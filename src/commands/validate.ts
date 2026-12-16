import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import type { Style } from '../output.js';
import { findConfig, loadConfig, requiredVariables, selectEnvironment, type Issue, type ProjectConfig } from '../project/config.js';
import { docsFromFiles, readProjectFiles } from '../project/loader.js';
import { checkReferences, leftoverTodos } from '../project/references.js';
import { readScenarios, scenarioAgent } from '../project/scenarios.js';
import { countResources } from '../project/plan.js';

export interface ValidateResult {
  valid: true;
  file: string;
  project: string;
  environments: Array<{ name: string; protected: boolean; variables: string[] }>;
  /** The environment whose variables were checked, if any. */
  checkedEnvironment?: { name: string; explicit: boolean; set: string[]; missing: string[] };
  /** Resource documents in the files. */
  resources: number;
  /** Simulator scenarios in tests/scenarios. */
  scenarios: number;
  /** References between resources were checked and are intact. */
  referencesOk: true;
  /** Markdown files that still contain TODO text from `cgy add` (warning only). */
  todos: string[];
}

export const validateCommand: CommandRegistrar = (program, context) => {
  program
    .command('validate')
    .description('Check cognigy.yaml and the project files without contacting Cognigy')
    .addHelpText(
      'after',
      '\nAlso checks the environment variables of the environment (--env, CGY_ENV, or the only one defined).\nUnset variables are errors with --env / CGY_ENV and warnings otherwise, so validate works without secrets.',
    )
    .action(() => {
      const { output, options, cwd, env } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const result = validate(config, options.env, env);
      output.result(result, (r) => renderValidate(r, output.style));
    });
};

/**
 * `envName` is the explicitly chosen environment (--env or CGY_ENV). Without
 * one, the only environment is checked, and unset variables are only warnings.
 */
export function validate(config: ProjectConfig, envName: string | undefined, processEnv: NodeJS.ProcessEnv): ValidateResult {
  const issues: Issue[] = [];

  for (const [env, files] of Object.entries(config.overrides)) {
    for (const file of Object.keys(files)) {
      if (!existsSync(join(config.root, file))) issues.push({ path: `overrides.${env}.${file}`, message: 'file does not exist' });
    }
  }

  const names = Object.keys(config.environments);
  const target = envName ? selectEnvironment(config, envName).name : names.length === 1 ? names[0] : undefined;
  let checkedEnvironment: ValidateResult['checkedEnvironment'];
  if (target) {
    const variables = requiredVariables(config, target);
    const missing = variables.filter((v) => !processEnv[v]);
    checkedEnvironment = { name: target, explicit: Boolean(envName), set: variables.filter((v) => processEnv[v]), missing };
    if (envName) for (const v of missing) issues.push({ path: `environments.${target}`, message: `environment variable ${v} is not set` });
  }

  // Resource files: loadable (throws with all file problems) and references intact.
  const files = readProjectFiles(config.root);
  const docs = docsFromFiles(files);
  issues.push(...checkReferences(docs));
  // Simulator scenarios (cgy test): well-formed, and their agent is in the files.
  const scenarios = readScenarios(config.root);
  issues.push(...scenarios.issues);
  for (const sc of scenarios.scenarios) {
    const agent = scenarioAgent(sc, docs);
    if ('message' in agent) issues.push(agent);
  }

  if (issues.length > 0) {
    const list = issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n');
    throw new ConfigError(`The project at ${config.root} has problems:\n${list}`, { code: 'config.invalid', details: { file: config.path, issues } });
  }

  return {
    valid: true,
    file: config.path,
    project: config.project,
    environments: Object.values(config.environments).map((e) => ({
      name: e.name,
      protected: e.protected,
      variables: requiredVariables(config, e.name),
    })),
    ...(checkedEnvironment ? { checkedEnvironment } : {}),
    resources: countResources(docs.map((d) => d.path)),
    scenarios: scenarios.scenarios.length,
    referencesOk: true,
    todos: leftoverTodos(files),
  };
}

function renderValidate(r: ValidateResult, s: Style): string {
  const lines = [s.ok(`cognigy.yaml is valid (project '${r.project}')`), s.ok(`${r.resources} resources load, references OK`)];
  if (r.scenarios > 0) lines.push(s.ok(`${r.scenarios} scenario${r.scenarios === 1 ? '' : 's'} in tests/scenarios`));
  if (r.todos.length === 0) lines.push(s.ok('No TODO text left'));
  else for (const p of r.todos) lines.push(s.warn(`${p} still contains TODO text`));
  const c = r.checkedEnvironment;
  if (c) {
    if (c.set.length + c.missing.length === 0) lines.push(s.ok(`Environment '${c.name}' needs no variables`));
    for (const v of c.set) lines.push(s.ok(`${v} is set (environment '${c.name}')`));
    for (const v of c.missing) lines.push(s.warn(`${v} is not set (environment '${c.name}'); needed for status, pull, plan and apply`));
  } else {
    lines.push(s.info(`Environments ${r.environments.map((e) => e.name).join(', ')}: pass --env to check one's variables`));
  }
  return lines.join('\n');
}
