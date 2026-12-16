import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './helpers.js';

const INIT = ['init', '--base-url', 'https://api-trial.cognigy.ai', '--project-ref', '5f8e3c2a1b4d6e7f8a9b0c1d'];

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), 'cgy-proj-'));
}

test('init creates cognigy.yaml, folders and .gitignore entries', async () => {
  const dir = tempProject();
  writeFileSync(join(dir, '.gitignore'), 'node_modules/');
  const r = await runCli(['--json', '--env', 'staging', ...INIT, '--project', 'acme support'], { cwd: dir });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.environment, 'staging');
  assert.equal(out.apiKeyVariable, 'CGY_STAGING_API_KEY');
  assert.ok(out.createdFolders.includes('tests/scenarios'));

  const yaml = readFileSync(join(dir, 'cognigy.yaml'), 'utf8');
  assert.match(yaml, /project: "acme support"/);
  assert.match(yaml, /apiKey: \$\{env:CGY_STAGING_API_KEY\}/);
  assert.ok(existsSync(join(dir, 'agents', '.gitkeep')));
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'node_modules/\n# Local secrets (cgy)\n.env\n.env.*\n');
});

test('init defaults: environment dev, project named after the folder', async () => {
  const dir = tempProject();
  const r = await runCli(['--json', ...INIT], { cwd: dir });
  const out = JSON.parse(r.stdout);
  assert.equal(out.environment, 'dev');
  assert.match(out.project, /^cgy-proj-/);
});

test('init refuses to overwrite without --force', async () => {
  const dir = tempProject();
  assert.equal((await runCli(INIT, { cwd: dir })).exitCode, 0);
  const again = await runCli(INIT, { cwd: dir });
  assert.equal(again.exitCode, 1);
  assert.match(again.stderr, /already exists/);
  assert.equal((await runCli([...INIT, '--force'], { cwd: dir })).exitCode, 0);
});

test('init without required flags is a usage error', async () => {
  const r = await runCli(['init'], { cwd: tempProject() });
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /Missing --base-url and --project-ref/);
});

test('validate accepts what init created', async () => {
  const dir = tempProject();
  await runCli(INIT, { cwd: dir });
  const r = await runCli(['--json', 'validate'], { cwd: dir });
  assert.equal(r.exitCode, 0, r.stdout);
  assert.deepEqual(JSON.parse(r.stdout).environments, [{ name: 'dev', protected: false, variables: ['CGY_DEV_API_KEY'] }]);
});

test('validate --env checks the variables are set', async () => {
  const dir = tempProject();
  await runCli(INIT, { cwd: dir });
  const missing = await runCli(['--json', '--env', 'dev', 'validate'], { cwd: dir });
  assert.equal(missing.exitCode, 1);
  assert.deepEqual(JSON.parse(missing.stdout).error.details.issues, [{ path: 'environments.dev', message: 'environment variable CGY_DEV_API_KEY is not set' }]);
  const ok = await runCli(['--env', 'dev', 'validate'], { cwd: dir, env: { CGY_DEV_API_KEY: 'x' } });
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /^✔ CGY_DEV_API_KEY is set \(environment 'dev'\)$/m);
});

test('validate checks the only environment without --env: unset variables are warnings, not errors', async () => {
  const dir = tempProject();
  await runCli(INIT, { cwd: dir });
  const r = await runCli(['validate'], { cwd: dir });
  assert.equal(r.exitCode, 0, 'works without secrets, e.g. in a pull request check');
  assert.equal(
    r.stdout,
    `✔ cognigy.yaml is valid (project '${r.stdout.split("'")[1]}')\n✔ 0 resources load, references OK\n✔ No TODO text left\n⚠ CGY_DEV_API_KEY is not set (environment 'dev'); needed for status, pull, plan and apply\n`,
  );
  assert.equal(r.stderr, '');
  const set = await runCli(['--json', 'validate'], { cwd: dir, env: { CGY_DEV_API_KEY: 'x' } });
  assert.deepEqual(JSON.parse(set.stdout).checkedEnvironment, { name: 'dev', explicit: false, set: ['CGY_DEV_API_KEY'], missing: [] });
});

test('validate with several environments and no --env lists them', async () => {
  const dir = tempProject();
  await runCli(INIT, { cwd: dir });
  const path = join(dir, 'cognigy.yaml');
  writeFileSync(path, readFileSync(path, 'utf8') + '  prod:\n    baseUrl: https://api.example.com\n    projectRef: p\n    apiKey: ${env:CGY_PROD_API_KEY}\n');
  const r = await runCli(['validate'], { cwd: dir });
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /^ℹ Environments dev, prod: pass --env to check one's variables$/m);
  assert.equal(r.stderr, '');
  const explicit = await runCli(['--env', 'prod', 'validate'], { cwd: dir });
  assert.equal(explicit.exitCode, 1, '--env makes unset variables errors');
});

test('validate reports overrides that point at missing files', async () => {
  const dir = tempProject();
  await runCli(INIT, { cwd: dir });
  const path = join(dir, 'cognigy.yaml');
  writeFileSync(path, `${readFileSync(path, 'utf8')}overrides:\n  dev:\n    llms/main.yaml:\n      model: x\n`);
  const r = await runCli(['--json', 'validate'], { cwd: dir });
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.stdout).error.details.issues[0].path, 'overrides.dev.llms/main.yaml');
});

test('validate without cognigy.yaml: exit 1 with a hint', async () => {
  const r = await runCli(['validate'], { cwd: tempProject() });
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /Hint: Run 'cgy init'/);
});

test('validate with an unknown --env is a usage error', async () => {
  const dir = tempProject();
  await runCli(INIT, { cwd: dir });
  assert.equal((await runCli(['--env', 'prod', 'validate'], { cwd: dir })).exitCode, 2);
});

test('status marks are coloured on a terminal, plain otherwise, and NO_COLOR / FORCE_COLOR win', async () => {
  const { colorEnabled, makeStyle } = await import('../src/output.js');
  assert.equal(makeStyle(true).ok('x'), '\x1b[32m✔\x1b[39m x');
  assert.equal(makeStyle(false).warn('x'), '⚠ x');
  assert.equal(colorEnabled({ isTTY: true }, {}), true);
  assert.equal(colorEnabled({ isTTY: false }, {}), false);
  assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: '1' }), true);
});
