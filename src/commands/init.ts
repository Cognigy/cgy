import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ConfigError, UsageError } from '../errors.js';
import type { CommandRegistrar } from '../main.js';
import { CONFIG_FILE, parseConfig } from '../project/config.js';
import { GITIGNORE_LINES, RESOURCE_FOLDERS, apiKeyVariable } from '../project/layout.js';
import { CI_PROVIDERS, ciFiles, type CiProvider } from '../project/ci-templates.js';
import { cliVersion } from '../version.js';
import { AI_SKILL_PATHS, aiSkillFiles } from '../project/ai-skill.js';

interface InitOptions {
  project?: string;
  baseUrl?: string;
  projectRef?: string;
  force: boolean;
  ci?: string;
  /** --ai-skill: true, --no-ai-skill: false, neither: undefined (written with a new project). */
  aiSkill?: boolean;
}

/** Files written, and those that existed and were kept. */
export interface WrittenFiles {
  written: string[];
  kept: string[];
}

export interface InitResult {
  root: string;
  config: string;
  project: string;
  environment: string;
  apiKeyVariable: string;
  createdFolders: string[];
  gitignoreUpdated: boolean;
  /** Pipeline files written (--ci), and those that existed and were kept. */
  ci?: WrittenFiles & { provider: CiProvider };
  /** The skill for AI coding clients (not with --no-ai-skill). */
  aiSkill?: WrittenFiles;
}

/** `init --ci` or `init --ai-skill` in a project that has cognigy.yaml: only those files. */
export interface InitFilesResult {
  root: string;
  ci?: WrittenFiles & { provider: CiProvider };
  aiSkill?: WrittenFiles;
}

export const initCommand: CommandRegistrar = (program, context) => {
  program
    .command('init')
    .description('Create cognigy.yaml and the project folders in the current directory')
    .option('--project <name>', 'project name (default: the directory name)')
    .option('--base-url <url>', 'API base URL of the first environment, e.g. https://api-trial.cognigy.ai')
    .option('--project-ref <ref>', 'ID or name of the Cognigy project for the first environment')
    .option('--ci <provider>', `also write pipeline files: ${CI_PROVIDERS.join(' or ')}; in a project that has cognigy.yaml, only those`)
    .option('--ai-skill', 'in a project that has cognigy.yaml: write only the skill for AI coding clients')
    .option('--no-ai-skill', 'do not write the skill for AI coding clients')
    .option('--force', 'overwrite an existing cognigy.yaml (and pipeline and skill files)', false)
    .addHelpText(
      'after',
      `\nThe first environment is named by --env (default: dev). Its API key is read from CGY_<ENV>_API_KEY.\nThe pipeline files expect the environments staging and prod; see docs/guide/pipelines.md.\nThe skill tells AI coding clients (Claude Code, Codex, GitHub Copilot, Cursor, Gemini CLI) how to work on the project with cgy.\nIt is written to ${AI_SKILL_PATHS.join(' and ')}: commit it, and refresh it after upgrading cgy with --ai-skill --force.`,
    )
    .action((opts: InitOptions) => {
      const { output, options, cwd } = context();
      const provider = opts.ci === undefined ? undefined : ciProvider(opts.ci);
      const root = resolve(cwd);
      if ((provider || opts.aiSkill === true) && !opts.baseUrl && !opts.projectRef && existsSync(join(root, CONFIG_FILE))) {
        const only: InitFilesResult = { root };
        if (provider) only.ci = writeCi(root, provider, opts.force);
        if (opts.aiSkill === true) only.aiSkill = writeAiSkill(root, opts.force);
        output.result(only, (r) => [...(r.ci ? [renderCi(r.ci)] : []), ...(r.aiSkill ? [renderAiSkill(r.aiSkill)] : [])].join('\n'));
        return;
      }
      const result = init(cwd, { ...opts, environment: options.env ?? 'dev' });
      if (provider) result.ci = writeCi(result.root, provider, opts.force);
      if (opts.aiSkill !== false) result.aiSkill = writeAiSkill(result.root, opts.force);
      output.result(result, renderInit);
    });
};

export function init(cwd: string, opts: InitOptions & { environment: string }): InitResult {
  const missing = [!opts.baseUrl && '--base-url', !opts.projectRef && '--project-ref'].filter(Boolean);
  if (missing.length > 0) {
    throw new UsageError(`Missing ${missing.join(' and ')}`, {
      hint: "Example: cgy init --env dev --base-url https://api-trial.cognigy.ai --project-ref 5f8e3c2a1b4d6e7f8a9b0c1d",
    });
  }

  const root = resolve(cwd);
  const configPath = join(root, CONFIG_FILE);
  if (existsSync(configPath) && !opts.force) {
    throw new ConfigError(`${CONFIG_FILE} already exists in ${root}`, { code: 'config.exists', hint: 'Use --force to overwrite it.' });
  }

  const project = opts.project ?? basename(root);
  const variable = apiKeyVariable(opts.environment);
  const yaml = renderConfig(project, opts.environment, opts.baseUrl as string, opts.projectRef as string, variable);
  // Validate before writing, so init never produces a file that validate rejects.
  parseConfig(yaml, configPath);
  writeFileSync(configPath, yaml);

  const createdFolders: string[] = [];
  for (const folder of RESOURCE_FOLDERS) {
    const dir = join(root, folder);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.gitkeep'), '');
      createdFolders.push(folder);
    }
  }

  const gitignorePath = join(root, '.gitignore');
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const add = GITIGNORE_LINES.filter((l) => !present.has(l));
  if (add.length > 0) {
    const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n';
    writeFileSync(gitignorePath, `${existing}${prefix}# Local secrets (cgy)\n${add.join('\n')}\n`);
  }

  return {
    root,
    config: configPath,
    project,
    environment: opts.environment,
    apiKeyVariable: variable,
    createdFolders,
    gitignoreUpdated: add.length > 0,
  };
}

function ciProvider(value: string): CiProvider {
  if (!(CI_PROVIDERS as string[]).includes(value)) throw new UsageError(`Unknown --ci provider '${value}' (${CI_PROVIDERS.join(', ')})`, { code: 'init.ci' });
  return value as CiProvider;
}

/** Writes `files` (path relative to `root` → text); existing ones are kept unless `force`. */
function writeFiles(root: string, files: Record<string, string>, force: boolean): WrittenFiles {
  const written: string[] = [];
  const kept: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    if (existsSync(file) && !force) {
      kept.push(path);
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    written.push(path);
  }
  return { written, kept };
}

/** Writes the provider's pipeline files; existing ones are kept unless `force`. */
export function writeCi(root: string, provider: CiProvider, force: boolean): WrittenFiles & { provider: CiProvider } {
  return { provider, ...writeFiles(root, ciFiles(provider, cliVersion()), force) };
}

/** Writes the skill for AI coding clients (src/project/ai-skill.ts); existing files are kept unless `force`. */
function writeAiSkill(root: string, force: boolean): WrittenFiles {
  return writeFiles(root, aiSkillFiles(), force);
}

function renderAiSkill(skill: WrittenFiles): string {
  const lines: string[] = [];
  if (skill.written.length > 0) lines.push(`Wrote the skill for AI coding clients (commit it with the project): ${skill.written.join(', ')}`);
  if (skill.kept.length > 0) lines.push(`Kept the existing skill for AI coding clients (--ai-skill --force overwrites it): ${skill.kept.join(', ')}`);
  return lines.join('\n');
}

function renderCi(ci: WrittenFiles & { provider: CiProvider }): string {
  const lines: string[] = [];
  if (ci.written.length > 0) lines.push(`Wrote the ${ci.provider === 'github' ? 'GitHub Actions' : 'GitLab CI'} pipeline: ${ci.written.join(', ')}`);
  if (ci.kept.length > 0) lines.push(`Kept existing files (--force overwrites them): ${ci.kept.join(', ')}`);
  lines.push('Set up the environments and secrets it needs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md');
  return lines.join('\n');
}

function quote(value: string): string {
  return /^[A-Za-z0-9._/:-]+$/.test(value) ? value : JSON.stringify(value);
}

export function renderConfig(project: string, env: string, baseUrl: string, projectRef: string, variable: string): string {
  return [
    '# NiCE Cognigy CLI project — see SPEC.md §5 of github.com/Cognigy/cgy',
    '# Never put secrets here: use ${env:NAME} placeholders and set the variables',
    '# in your shell or CI secret store.',
    'version: 1',
    `project: ${quote(project)}`,
    '',
    'environments:',
    `  ${env}:`,
    `    baseUrl: ${quote(baseUrl)}`,
    `    projectRef: ${quote(projectRef)}`,
    `    apiKey: \${env:${variable}}`,
    '',
  ].join('\n');
}

function renderInit(r: InitResult): string {
  const lines = [`Created ${CONFIG_FILE} for project '${r.project}' with environment '${r.environment}'.`];
  if (r.createdFolders.length > 0) lines.push(`Created folders: ${r.createdFolders.join(', ')}`);
  if (r.gitignoreUpdated) lines.push('Added .env files to .gitignore.');
  if (r.ci) lines.push(renderCi(r.ci));
  if (r.aiSkill) lines.push(renderAiSkill(r.aiSkill));
  lines.push('', 'Next:', `  export ${r.apiKeyVariable}=<your API key>`, `  cgy validate --env ${r.environment}`, `  cgy status --env ${r.environment}   # check the connection`, `  cgy pull --env ${r.environment}     # write the project's resources into files`);
  return lines.join('\n');
}
