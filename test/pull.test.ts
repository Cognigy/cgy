import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

const fake = new FakeCognigy();
let seed = 'a';
fake.pkg = () => samplePackage(seed);

before(() => fake.start());
after(() => fake.stop());

const env = { CGY_DEV_API_KEY: KEY };

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' }).toString();
}

function project(extraYaml = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-pull-'));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n${extraYaml}`,
  );
  git(dir, 'init', '-q', '-b', 'main');
  // An identity of its own: the first pull commits (pull.authors), here and on CI alike.
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('pull writes the files, reports unmanaged types and cleans up the package', async () => {
  seed = 'a';
  const dir = project();
  const deletedBefore = fake.deletedPackages;
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.added.length, 21); // with project/settings.yaml
  assert.deepEqual(out.notManaged, { simulation: 1 }); // locale is not reported: it comes with the resources
  assert.ok(existsSync(join(dir, 'agents', 'acme-support', 'agent.yaml')));
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), '1. Ask.\n2. Refund.');
  assert.equal(fake.deletedPackages, deletedBefore + 1, 'temporary package deleted');
  // No deployed commit, but a branch with commits: the state is committed on top of it.
  assert.equal(out.mode, 'commit');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.match(git(dir, 'log', '-1', '--format=%s'), /^cgy pull dev: 'Acme' as of /);
});

test('the first pull commits by author; with pull.authors: false it writes the files and commits nothing', async () => {
  seed = 'a';
  const dir = project();
  const original = fake.pkg;
  fake.pkg = () => {
    const pkg = samplePackage(seed);
    for (const d of Object.values(pkg) as Array<Record<string, unknown>>) {
      if (d.referenceId === 'skill-ref') Object.assign(d, { lastChangedBy: 'a'.repeat(24), lastChanged: 1795000000 });
    }
    return pkg;
  };
  fake.users = { ['a'.repeat(24)]: { name: 'Jane Doe', email: 'jane@example.com' } };
  try {
    const r = await runCli(['pull'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Committed the state of 'Acme' \(dev\): 21 added/);
    assert.match(r.stdout, /Jane Doe \(2 files\)/);
    assert.equal(git(dir, 'log', '-1', '--format=%an', '--', 'skills/refunds/instructions.md').trim(), 'Jane Doe');
    assert.equal(git(dir, 'log', '-1', '--format=%an', '--', 'agents').trim(), 'T', 'no editor: whoever ran cgy');
    assert.equal(git(dir, 'status', '--porcelain'), '');
    assert.match((await runCli(['pull'], { cwd: dir, env })).stdout, /The files match 'Acme' \(dev\)\./);

    const off = project('pull:\n  authors: false\n');
    const w = await runCli(['--json', 'pull'], { cwd: off, env });
    assert.equal(JSON.parse(w.stdout).mode, 'write');
    assert.notEqual(git(off, 'status', '--porcelain'), '', 'written, not committed');
  } finally {
    fake.pkg = original;
    fake.users = {};
  }
});

test('a second pull of an unchanged project changes nothing (R4)', async () => {
  seed = 'a';
  const dir = project();
  await runCli(['pull'], { cwd: dir, env }); // commits (see above)
  seed = 'b'; // fresh export: every package-local id differs
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.added, out.changed, out.deleted], [[], [], []]);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('pull refuses to overwrite uncommitted changes, unless --force', async () => {
  seed = 'a';
  const dir = project();
  await runCli(['pull'], { cwd: dir, env }); // commits (see above)
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'my local edit');

  const refused = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(refused.exitCode, 1);
  const err = JSON.parse(refused.stdout).error;
  assert.equal(err.code, 'pull.dirty');
  assert.deepEqual(err.details.paths, ['skills/refunds/instructions.md']);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'my local edit');

  const dry = await runCli(['--json', 'pull', '--dry-run'], { cwd: dir, env });
  assert.equal(dry.exitCode, 0);
  assert.deepEqual(JSON.parse(dry.stdout).changed, ['skills/refunds/instructions.md']);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'my local edit');

  const forced = await runCli(['pull', '--force'], { cwd: dir, env });
  assert.equal(forced.exitCode, 0);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), '1. Ask.\n2. Refund.');
});

test('fields overridden for the environment keep the values already in the files', async () => {
  seed = 'a';
  const dir = project('overrides:\n  dev:\n    llms/gpt-4o-mini/llm.yaml:\n      name: dev-model\n');
  await runCli(['pull'], { cwd: dir, env });
  const path = join(dir, 'llms', 'gpt-4o-mini', 'llm.yaml');
  // first pull: no base value yet, so the environment's value is not written
  assert.equal(parse(readFileSync(path, 'utf8')).name, undefined);
  writeFileSync(path, readFileSync(path, 'utf8').replace('$kind: largeLanguageModel\n', '$kind: largeLanguageModel\nname: base-model\n'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base value');
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(r.stdout).preservedOverrides, ['llms/gpt-4o-mini/llm.yaml: name']);
  assert.equal(parse(readFileSync(path, 'utf8')).name, 'base-model');
});
