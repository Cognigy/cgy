import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { CI_PROVIDERS, ciFiles } from '../src/project/ci-templates.js';
import { runCli } from './helpers.js';

const INIT = ['init', '--base-url', 'https://api-trial.cognigy.ai', '--project-ref', 'support'];
const GLOBAL = new Set(['--env', '--json', '--yes', '--verbose', '--config']);

test('pipeline templates are valid YAML', () => {
  for (const provider of CI_PROVIDERS) {
    for (const [path, text] of Object.entries(ciFiles(provider))) assert.doesNotThrow(() => parse(text), path);
  }
});

test('every cgy command in the templates exists, with every flag it uses', async () => {
  const calls = new Map<string, Set<string>>();
  for (const provider of CI_PROVIDERS) {
    for (const text of Object.values(ciFiles(provider))) {
      // Commands run by the pipeline: not comments, descriptions or messages.
      const lines = text.split('\n').filter((l) => !/^\s*#|description:|echo /.test(l));
      for (const m of lines.join('\n').matchAll(/\bcgy ([a-z]+)((?: [^\n;|>]*)?)/g)) {
        const command = m[1] as string;
        const flags = calls.get(command) ?? new Set<string>();
        for (const f of (m[2] ?? '').matchAll(/(?:^|\s|\{)(--[a-z-]+)/g)) flags.add(f[1] as string);
        calls.set(command, flags);
      }
    }
  }
  assert.deepEqual([...calls.keys()].sort(), ['apply', 'plan', 'release', 'rollback', 'test', 'validate']);
  for (const [command, flags] of calls) {
    const help = (await runCli([command, '--help'])).stdout;
    for (const flag of flags) assert.ok(GLOBAL.has(flag) || help.includes(flag), `cgy ${command} has no ${flag}`);
  }
});

test('init --ci github writes the workflows; existing files are kept unless --force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-ci-'));
  const r = await runCli(['--json', ...INIT, '--ci', 'github'], { cwd: dir });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).ci.written, ['.github/workflows/cognigy-plan.yml', '.github/workflows/cognigy-deploy.yml', '.github/workflows/cognigy-rollback.yml']);
  assert.match(readFileSync(join(dir, '.github/workflows/cognigy-deploy.yml'), 'utf8'), /cgy test --env prod --candidate/);
  // One queue per environment, not one for the workflow: a waiting production approval must not hold back staging.
  const deploy = readFileSync(join(dir, '.github/workflows/cognigy-deploy.yml'), 'utf8');
  assert.doesNotMatch(deploy, /^concurrency:/m);
  assert.deepEqual(deploy.match(/group: cognigy-\w+/g), ['group: cognigy-staging', 'group: cognigy-production', 'group: cognigy-production']);
  assert.match(readFileSync(join(dir, '.github/workflows/cognigy-rollback.yml'), 'utf8'), /group: cognigy-\$\{\{ inputs\.environment == 'prod' && 'production' \|\| 'staging' \}\}/);

  // In a project that has cognigy.yaml: only the pipeline files.
  writeFileSync(join(dir, '.github/workflows/cognigy-plan.yml'), 'mine');
  const again = JSON.parse((await runCli(['--json', 'init', '--ci', 'github'], { cwd: dir })).stdout);
  assert.deepEqual(again.ci.kept, ['.github/workflows/cognigy-plan.yml', '.github/workflows/cognigy-deploy.yml', '.github/workflows/cognigy-rollback.yml']);
  assert.equal(readFileSync(join(dir, '.github/workflows/cognigy-plan.yml'), 'utf8'), 'mine');
  await runCli(['--json', 'init', '--ci', 'github', '--force'], { cwd: dir });
  assert.notEqual(readFileSync(join(dir, '.github/workflows/cognigy-plan.yml'), 'utf8'), 'mine');

  assert.equal((await runCli(['--json', 'init', '--ci', 'gitlab'], { cwd: dir })).exitCode, 0);
  assert.ok(existsSync(join(dir, '.gitlab-ci.yml')));
  assert.equal((await runCli(['--json', 'init', '--ci', 'jenkins'], { cwd: dir })).exitCode, 2);
});
