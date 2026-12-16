import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { driftedResources } from '../src/project/drift.js';
import { MANAGED_ROOTS } from '../src/project/files.js';
import { filesAtCommit } from '../src/project/git.js';
import { normalizePackage, type NormalizedDoc } from '../src/project/normalize.js';
import type { Plan } from '../src/project/plan.js';
import { writeFileSet } from '../src/project/writer.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage, sampleProjectFiles } from './fixtures/package.js';
import { runCli } from './helpers.js';

// --- pure ---------------------------------------------------------------------------

const empty = (): Plan => ({ creates: [], updates: [], renames: [], deletes: [], unchanged: 0 });
const change = (resource: string) => ({ resource, files: [{ path: `${resource}/x.yaml`, change: 'changed' as const }] });

test('driftedResources: what changed in the environment, and whether apply would undo it', () => {
  const sinceDeploy = { ...empty(), updates: [change('skills/a'), change('skills/b')], deletes: [change('tools/new')], creates: [change('personas/gone')] };
  const plan = { ...empty(), updates: [change('skills/a')], deletes: [change('tools/new')] };
  const drift = driftedResources(sinceDeploy, plan);
  assert.deepEqual(
    drift.map((d) => [d.resource, d.change, d.overwritten]),
    [
      ['personas/gone', 'deleted', false], // the files no longer have it either
      ['skills/a', 'changed', true],
      ['skills/b', 'changed', false], // already pulled into the files
      ['tools/new', 'created', true],
    ],
  );
  assert.equal(driftedResources(sinceDeploy, plan, ['skills/a'])[1]?.overwritten, false, 'a change apply cannot make leaves the resource alone');
});

test('filesAtCommit reads the files of a commit, relative to a project in a subfolder', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'cgy-git-'));
  const root = join(repo, 'bot');
  mkdirSync(join(root, 'skills', 'a'), { recursive: true });
  writeFileSync(join(root, 'skills', 'a', 'skill.yaml'), 'name: a\n');
  writeFileSync(join(root, 'skills', 'a', 'instructions.md'), 'line\n\nwith ünïcode and no trailing newline');
  writeFileSync(join(root, 'cognigy.yaml'), 'version: 1\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'y'], { cwd: repo });
  writeFileSync(join(root, 'skills', 'a', 'skill.yaml'), 'name: changed afterwards\n');

  const files = await filesAtCommit(root, 'HEAD', ['skills', 'tools']);
  assert.deepEqual(Object.fromEntries(files ?? []), {
    'skills/a/instructions.md': 'line\n\nwith ünïcode and no trailing newline',
    'skills/a/skill.yaml': 'name: a\n',
  });
  assert.deepEqual([...((await filesAtCommit(root, 'HEAD~1', ['skills'])) ?? [])], []);
  assert.equal(await filesAtCommit(root, 'f'.repeat(40), ['skills']), undefined);
});

// --- plan and apply against the fake ------------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.lexiconReadStatus = undefined;
  fake.onExport = undefined;
  fake.merges = [];
});
const env = { CGY_DEV_API_KEY: KEY };

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' }).toString();
}

/** A project whose files match the fake, deployed with apply: tagged, and recorded in the environment. */
async function deployed(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-drift-'));
  writeFileSet(dir, sampleProjectFiles(), MANAGED_ROOTS);
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).deployedTag.tag, 'cgy/deployed/dev');
  return dir;
}

/** Nothing says what was deployed: no deploy record in the environment and no tag, as in a project cgy never deployed to. */
function forgetDeploy(dir: string): void {
  git(dir, 'tag', '-d', 'cgy/deployed/dev');
  fake.lexicons = [];
}

const record = () => fake.lexicons.find((l) => l.name === 'cgy deployed dev');

/** Someone edits the skill in Cognigy. */
function changeSkillInCognigy(text: string): void {
  fake.state = (fake.state ?? []).map((d): NormalizedDoc => (d.type === 'aiAgentV2Skill' ? { ...d, doc: { ...d.doc, instructions: text } } : d));
}

test('apply without a deploy record and a deployed tag says that drift is not checked and what it overwrites and deletes', async () => {
  const dir = await deployed();
  forgetDeploy(dir);
  writeFileSync(join(dir, 'agents', 'acme-support', 'instructions.md'), 'Edited in git.');
  git(dir, 'commit', '-qam', 'edit the agent');
  // Meanwhile in Cognigy: the skill is edited and a tool is created.
  changeSkillInCognigy('Edited in Cognigy.');
  const tool = fake.state?.find((d) => d.type === 'aiAgentV2Tool');
  assert.ok(tool);
  fake.state?.push({ ...tool, key: 'aiAgentV2Tool:made-in-cognigy', doc: { ...tool.doc, name: 'made_in_cognigy', referenceId: 'made-in-cognigy' } });

  const shown = await runCli(['apply'], { cwd: dir, env });
  assert.equal(shown.exitCode, 2);
  assert.match(shown.stderr, /^Warning: Drift not checked: nothing was deployed to 'dev' by cgy yet .*\n {2}This apply overwrites 2 and deletes 1 of the resources in 'dev': .*\n {2}To see what was changed there: cgy pull --env dev on a separate branch/m);
  // With --json the warning is not printed: the error has the same.
  const unconfirmed = await runCli(['--json', 'apply'], { cwd: dir, env });
  assert.equal(unconfirmed.exitCode, 2);
  const details = JSON.parse(unconfirmed.stdout).error.details;
  assert.match(details.drift.reason, /nothing was deployed to 'dev' by cgy yet/);
  assert.deepEqual({ ...details.drift, reason: '' }, { checked: false, reason: '', overwritten: 2, deleted: 1 });

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual(result.drift, details.drift);

  // With the commit recorded again, the next apply checks drift and names the commit.
  const again = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(again.stdout).drift, { checked: true, base: git(dir, 'rev-parse', 'HEAD').trim() });
});

test('the drift warning counts the deletes apply makes, not the planned ones it skips', async () => {
  const dir = await deployed();
  forgetDeploy(dir);
  // Another skill in Cognigy, and the skill in git moved into that skill's folder: the plan
  // deletes skills/refunds, but the resource is still in the files, so apply does not delete it.
  const skill = fake.state?.find((d) => d.type === 'aiAgentV2Skill');
  assert.ok(skill);
  fake.state?.push({ ...skill, key: 'aiAgentV2Skill:returns', doc: { ...skill.doc, name: 'Returns', referenceId: 'returns' } });
  git(dir, 'mv', 'skills/refunds', 'skills/returns');
  git(dir, 'commit', '-qm', 'move the skill');

  const plan = await runCli(['--json', 'plan'], { cwd: dir, env });
  assert.deepEqual(
    JSON.parse(plan.stdout).deletes.map((d: { resource: string }) => d.resource),
    ['skills/refunds'],
  );
  const shown = await runCli(['apply'], { cwd: dir, env });
  assert.equal(shown.exitCode, 2);
  assert.match(shown.stderr, /This apply overwrites 1 and deletes 0 of the resources in 'dev'/);
});

test('a first deploy that only creates resources does not warn about drift', async () => {
  const dir = await deployed();
  forgetDeploy(dir);
  fake.state = (fake.state ?? []).filter((d) => d.type !== 'aiAgentV2Skill' && d.type !== 'aiAgentV2Tool');
  const r = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr + r.stdout, /Drift (was )?not checked/);
});

test('plan without a deploy record and a deployed tag says drift was not checked', async () => {
  const dir = await deployed();
  forgetDeploy(dir);
  const r = await runCli(['--json', 'plan'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  const drift = JSON.parse(r.stdout).drift;
  assert.equal(drift.checked, false);
  assert.match(drift.reason, /nothing was deployed to 'dev' by cgy yet/);
});

test('a change made in Cognigy shows as drift; apply refuses to undo it (exit 3) unless --discard-drift', async () => {
  const dir = await deployed();
  const clean = await runCli(['plan'], { cwd: dir, env });
  assert.match(clean.stdout, /No drift since the deploy of [0-9a-f]{7}/);

  changeSkillInCognigy('Edited in the UI.');
  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 3, 'drift apply would undo beats pending changes (4)');
  const drift = JSON.parse(plan.stdout).drift;
  assert.deepEqual(
    drift.resources.map((r: { resource: string; change: string; overwritten: boolean }) => [r.resource, r.change, r.overwritten]),
    [['skills/refunds', 'changed', true]],
  );
  const text = await runCli(['plan'], { cwd: dir, env });
  assert.match(text.stdout, /! skills\/refunds {2}changed, apply would undo it/);

  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 3);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'apply.drift');
  assert.match(error.hint, /cgy pull --env dev/);
  assert.doesNotMatch(error.message, /\n/, 'with --json the list is in details.drift, not in the message');
  assert.equal(fake.merges.length, 0, 'nothing changed');

  const discarded = await runCli(['--json', 'apply', '--yes', '--discard-drift'], { cwd: dir, env });
  assert.equal(discarded.exitCode, 0, discarded.stdout + discarded.stderr);
  assert.deepEqual(JSON.parse(discarded.stdout).discardedDrift.map((d: { resource: string }) => d.resource), ['skills/refunds']);
  const skill = fake.state?.find((d) => d.type === 'aiAgentV2Skill');
  assert.equal(skill?.doc.instructions, '1. Ask.\n2. Refund.', 'the files won');

  // Applying the same commit again with changes: the record is not written again, and the text says it already names the commit.
  changeSkillInCognigy('Edited in the UI again.');
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  const again = await runCli(['apply', '--yes', '--discard-drift'], { cwd: dir, env });
  assert.equal(again.exitCode, 0, again.stderr);
  assert.match(again.stdout, /^Applied to /m);
  assert.match(again.stdout, new RegExp(`^'dev' already records ${head.slice(0, 7)} as its deployed commit\\.$`, 'm'));
  assert.doesNotMatch(again.stdout, /Recorded /);
});

test('a change made in Cognigy and pulled into git does not block; the next deploy clears it', async () => {
  const dir = await deployed();
  changeSkillInCognigy('Edited in the UI.');
  const pulled = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(pulled.exitCode, 0, pulled.stderr);
  assert.equal(JSON.parse(pulled.stdout).mode, 'merge', 'with a deployed tag, pull merges and commits');
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'Edited in the UI.');

  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stdout);
  assert.deepEqual(JSON.parse(plan.stdout).drift.resources.map((r: { overwritten: boolean }) => r.overwritten), [false]);

  const applied = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(applied.exitCode, 0, applied.stdout + applied.stderr);
  const after = await runCli(['--json', 'plan'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(after.stdout).drift.resources, [], 'the tag moved to the commit with the change');
});

test('the same lines changed in Cognigy and in git: after pull and the resolved conflict, apply is not blocked', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Edited in git.');
  git(dir, 'commit', '-qam', 'edit the skill');
  changeSkillInCognigy('Edited in the UI.');

  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 3, 'before the pull, apply would undo the UI change');

  const pulled = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(pulled.exitCode, 1);
  assert.equal(JSON.parse(pulled.stdout).error.code, 'pull.conflicts');
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Edited in git and in the UI.');
  git(dir, 'commit', '-qam', 'resolve');

  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 4, 'pending changes, no blocking drift');
  const [drifted] = JSON.parse(plan.stdout).drift.resources;
  assert.equal(drifted.resource, 'skills/refunds');
  assert.equal(drifted.overwritten, false);
  assert.match(drifted.merged, /^[0-9a-f]{40}$/);
  assert.match(git(dir, 'log', '-1', '--format=%s', drifted.merged), /^cgy pull dev/, 'the commit pull made of the environment');
  const text = await runCli(['plan'], { cwd: dir, env });
  assert.match(text.stdout, /! skills\/refunds {2}changed, apply keeps it \(merged in [0-9a-f]{7}\)/);
  const markdown = await runCli(['plan', '--format', 'markdown'], { cwd: dir, env });
  assert.match(markdown.stdout, /keeps it \(merged in `[0-9a-f]{7}`\)/);

  const applied = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(applied.exitCode, 0, applied.stdout + applied.stderr);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'Edited in git and in the UI.');
  const after = await runCli(['--json', 'plan'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(after.stdout).drift.resources, []);
});

test('different fields of one resource changed in Cognigy and in git: pull merges them and apply is not blocked', async () => {
  const dir = await deployed();
  const skillFile = join(dir, 'skills', 'refunds', 'skill.yaml');
  writeFileSync(skillFile, readFileSync(skillFile, 'utf8').replace('description: Refunds', 'description: Refunds and returns'));
  git(dir, 'commit', '-qam', 'describe the skill');
  changeSkillInCognigy('Edited in the UI.');

  const pulled = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(pulled.exitCode, 0, pulled.stdout + pulled.stderr);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'Edited in the UI.');
  assert.match(readFileSync(skillFile, 'utf8'), /description: Refunds and returns/);

  const applied = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(applied.exitCode, 0, applied.stdout + applied.stderr);
  const skill = fake.state?.find((d) => d.type === 'aiAgentV2Skill');
  assert.equal(skill?.doc.instructions, 'Edited in the UI.');
  assert.equal(skill?.doc.description, 'Refunds and returns');
});

test('a change made in Cognigy again after the pull blocks apply again', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Edited in git.');
  git(dir, 'commit', '-qam', 'edit the skill');
  changeSkillInCognigy('Edited in the UI.');
  assert.equal((await runCli(['pull'], { cwd: dir, env })).exitCode, 1);
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Resolved.');
  git(dir, 'commit', '-qam', 'resolve');

  changeSkillInCognigy('Edited in the UI once more.');
  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 3, refused.stdout);
  assert.equal(JSON.parse(refused.stdout).error.code, 'apply.drift');
  assert.equal(fake.merges.length, 0, 'nothing changed');
});

test('an older commit than the deployed one: a protected environment refuses it, others warn', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const second = git(dir, 'rev-parse', 'HEAD').trim();

  // An old pipeline run started again: the checkout is the first commit.
  git(dir, 'checkout', '-q', first);
  const warned = await runCli(['apply'], { cwd: dir, env });
  assert.match(warned.stderr, new RegExp(`${first.slice(0, 7)} is older than the commit deployed to 'dev' \\(${second.slice(0, 7)}\\)`));
  // With --json the warning is in the document (and still on stderr).
  const json = await runCli(['--json', 'apply'], { cwd: dir, env });
  const doc = JSON.parse(json.stdout);
  assert.equal(doc.error.code, 'apply.not_confirmed');
  assert.ok(doc.warnings.some((w: string) => w.startsWith(`${first.slice(0, 7)} is older than the commit deployed to 'dev'`)), JSON.stringify(doc.warnings));
  assert.match(json.stderr, /^Warning: \w{7} is older than the commit deployed/m);

  // The same in a protected environment is refused.
  git(dir, 'checkout', '-q', 'main');
  const config = join(dir, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '    protected: true\n');
  git(dir, 'commit', '-qam', 'protect dev');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const third = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Fourth version.');
  git(dir, 'commit', '-qam', 'fourth');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  git(dir, 'checkout', '-q', third);

  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 1, refused.stdout);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'apply.older_commit');
  assert.match(error.hint, /--allow-older/);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'Fourth version.', 'nothing changed');

  const allowed = await runCli(['--json', 'apply', '--yes', '--allow-older'], { cwd: dir, env });
  assert.equal(allowed.exitCode, 0, allowed.stdout + allowed.stderr);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'Second version.');
});

test('a commit on another branch, without the deployed one: a protected environment refuses it, others warn', async () => {
  const dir = await deployed();
  git(dir, 'branch', 'feature');
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'New refund policy.');
  git(dir, 'commit', '-qam', 'new policy');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const deployedCommit = git(dir, 'rev-parse', 'HEAD').trim();

  // The feature branch started before that deploy and does not have it.
  git(dir, 'checkout', '-q', 'feature');
  writeFileSync(join(dir, 'agents', 'acme-support', 'instructions.md'), 'Edited on the branch.');
  git(dir, 'commit', '-qam', 'feature work');
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  const warned = await runCli(['apply'], { cwd: dir, env });
  assert.match(warned.stderr, new RegExp(`${head.slice(0, 7)} does not contain the commit deployed to 'dev' \\(${deployedCommit.slice(0, 7)}\\)`));

  // The same in a protected environment is refused, before any change.
  const config = join(dir, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '    protected: true\n');
  git(dir, 'commit', '-qam', 'protect dev');
  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 1, refused.stdout);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'apply.diverged_commit');
  assert.match(error.hint, /--allow-older/);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'New refund policy.', 'nothing changed');
  assert.equal(error.details.shallow, undefined);

  // Only an unrelated branch is shallow: the two lines still meet here, so git can tell, and the message does not blame the clone.
  const other = mkdtempSync(join(tmpdir(), 'cgy-other-'));
  git(other, 'init', '-q', '-b', 'main');
  for (const n of ['1', '2']) git(other, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', n);
  git(dir, 'fetch', '-q', '--depth', '1', `file://${other}`, 'main:refs/remotes/other/main');
  assert.equal(git(dir, 'rev-parse', '--is-shallow-repository').trim(), 'true');
  const stillDiverged = JSON.parse((await runCli(['--json', 'apply', '--yes'], { cwd: dir, env })).stdout).error;
  assert.equal(stillDiverged.code, 'apply.diverged_commit');
  assert.match(stillDiverged.message, new RegExp(`^${git(dir, 'rev-parse', '--short=7', 'HEAD').trim()} does not contain the commit deployed to 'dev' \\(${deployedCommit.slice(0, 7)}\\)`));
  assert.equal(stillDiverged.details.shallow, undefined);
  assert.doesNotMatch(stillDiverged.hint, /unshallow/);

  // With the deployed commit merged in, the branch applies.
  git(dir, 'branch', 'without-the-deploy');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  const merged = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(merged.exitCode, 0, merged.stdout + merged.stderr);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'New refund policy.');

  // --allow-older applies a commit without the deployed one: its changes are taken back.
  git(dir, 'checkout', '-q', 'without-the-deploy');
  const allowed = await runCli(['--json', 'apply', '--yes', '--allow-older'], { cwd: dir, env });
  assert.equal(allowed.exitCode, 0, allowed.stdout + allowed.stderr);
  assert.notEqual(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'New refund policy.');
  assert.equal(git(dir, 'rev-parse', 'cgy/deployed/dev').trim(), git(dir, 'rev-parse', 'HEAD').trim());
});

test('a shallow clone that cuts the history off before the deployed commit: refused with a hint, applies after the history is fetched', async () => {
  const origin = await deployed();
  const config = join(origin, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '    protected: true\n');
  git(origin, 'commit', '-qam', 'protect dev');
  assert.equal((await runCli(['apply', '--yes'], { cwd: origin, env })).exitCode, 0);
  const deployedCommit = git(origin, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(origin, 'skills', 'refunds', 'instructions.md'), 'New refund policy.');
  git(origin, 'commit', '-qam', 'new policy');
  writeFileSync(join(origin, 'agents', 'acme-support', 'instructions.md'), 'Edited after the deploy.');
  git(origin, 'commit', '-qam', 'agent instructions');
  const before = JSON.stringify(fake.state);

  // What a pipeline with a shallow checkout has: the newest commit and the tag, not the commits between them.
  const clone = join(mkdtempSync(join(tmpdir(), 'cgy-shallow-')), 'clone');
  git(origin, 'clone', '-q', '--depth', '1', `file://${origin}`, clone);
  git(clone, 'fetch', '-q', '--depth', '1', 'origin', 'tag', 'cgy/deployed/dev');
  assert.equal(git(clone, 'rev-parse', '--is-shallow-repository').trim(), 'true');
  assert.equal(git(clone, 'rev-parse', 'cgy/deployed/dev').trim(), deployedCommit);

  // Git cannot tell here, and the message says so: it does not claim that the commit is missing.
  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: clone, env });
  assert.equal(refused.exitCode, 1, refused.stdout);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'apply.diverged_commit');
  assert.match(error.message, /^Cannot tell whether \w{7} contains the commit deployed to 'dev' \(\w{7}\): this is a shallow clone/);
  assert.match(error.hint, /git fetch --unshallow/);
  assert.equal(error.details.shallow, true);
  assert.equal(JSON.stringify(fake.state), before, 'nothing changed');

  // An environment that is not protected gets the same as a warning.
  const unprotected = join(clone, 'unprotected.yaml');
  writeFileSync(unprotected, readFileSync(join(clone, 'cognigy.yaml'), 'utf8').replace('    protected: true\n', ''));
  const warned = await runCli(['--config', 'unprotected.yaml', 'apply'], { cwd: clone, env });
  assert.equal(warned.exitCode, 2, warned.stdout + warned.stderr);
  assert.match(warned.stderr, /Warning: Cannot tell whether \w{7} contains the commit deployed to 'dev' .* shallow clone.* To check, fetch the history \(git fetch --unshallow/);
  assert.doesNotMatch(warned.stderr, /does not contain the commit/);
  rmSync(unprotected);

  // With the history, the same commit contains the deployed one.
  git(clone, 'fetch', '-q', '--unshallow');
  const applied = await runCli(['--json', 'apply', '--yes'], { cwd: clone, env });
  assert.equal(applied.exitCode, 0, applied.stdout + applied.stderr);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'New refund policy.');
  assert.equal(git(clone, 'rev-parse', 'cgy/deployed/dev').trim(), git(clone, 'rev-parse', 'HEAD').trim());
});

test('a resource deleted in Cognigy is drift; apply recreating it needs --discard-drift', async () => {
  const dir = await deployed();
  fake.state = (fake.state ?? []).filter((d) => d.type !== 'aiAgentV2Persona');
  const plan = await runCli(['--json', 'plan'], { cwd: dir, env });
  const drift = JSON.parse(plan.stdout).drift.resources;
  assert.deepEqual(
    drift.map((r: { resource: string; change: string }) => [r.resource, r.change]),
    [['personas/acme', 'deleted']],
  );
  const refused = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 3);
  assert.match(refused.stderr, /^Error: Applying would undo a change made in Cognigy since the deploy of \w{7}:\n {2}! personas\/acme {2}deleted\nNothing was changed\./m);
  assert.doesNotMatch(refused.stderr, /^Warning: Changed in Cognigy/m, 'listed once, in the error');
  const restored = await runCli(['apply', '--yes', '--discard-drift'], { cwd: dir, env });
  assert.equal(restored.exitCode, 0, restored.stderr);
  assert.ok(fake.state?.some((d) => d.type === 'aiAgentV2Persona'));
});

test('files outside the resource folders do not matter for the deployed tag; cognigy.yaml does', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Committed.');
  git(dir, 'commit', '-qam', 'edit the skill');
  writeFileSync(join(dir, 'notes.md'), 'untracked, not deployed');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).deployedTag.commit, git(dir, 'rev-parse', 'HEAD').trim());
  assert.equal(git(dir, 'rev-parse', 'cgy/deployed/dev').trim(), git(dir, 'rev-parse', 'HEAD').trim());

  // cognigy.yaml holds the overrides: an uncommitted change to it is deployed too.
  writeFileSync(join(dir, 'cognigy.yaml'), `${readFileSync(join(dir, 'cognigy.yaml'), 'utf8')}overrides:\n  dev:\n    skills/refunds/skill.yaml:\n      description: Refunds in dev\n`);
  const dirty = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(dirty.exitCode, 0, dirty.stdout + dirty.stderr);
  assert.equal(JSON.parse(dirty.stdout).deployedTag.removed, true);
});

test('with --config, uncommitted changes to that file remove the deployed tag', async () => {
  const dir = await deployed();
  git(dir, 'mv', 'cognigy.yaml', 'custom.yaml');
  git(dir, 'commit', '-qm', 'another name for the config file');
  const committed = await runCli(['--json', '--config', 'custom.yaml', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(committed.exitCode, 0, committed.stdout + committed.stderr);
  assert.equal(JSON.parse(committed.stdout).deployedTag.commit, git(dir, 'rev-parse', 'HEAD').trim());

  writeFileSync(join(dir, 'custom.yaml'), `${readFileSync(join(dir, 'custom.yaml'), 'utf8')}overrides:\n  dev:\n    skills/refunds/skill.yaml:\n      description: Refunds in dev\n`);
  const dirty = await runCli(['--json', '--config', 'custom.yaml', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(dirty.exitCode, 0, dirty.stdout + dirty.stderr);
  assert.equal(JSON.parse(dirty.stdout).deployedTag.removed, true);
  assert.equal(git(dir, 'tag', '--list', 'cgy/deployed/dev'), '');
});

test('with nothing to apply, the deployed tag and the deploy record do not move to a commit without the deployed one', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'notes.md'), 'on main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'notes');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const onMain = git(dir, 'rev-parse', 'HEAD').trim();
  assert.equal(git(dir, 'rev-parse', 'cgy/deployed/dev').trim(), onMain, 'a newer commit with the same files: the tag moves');
  assert.match(record()?.description ?? '', new RegExp(`commit=${onMain}\\.`), 'and the record');

  // A branch with the same resource files that does not have that commit.
  git(dir, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  writeFileSync(join(dir, 'other.md'), 'on the branch');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'other notes');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.match(result.deployedTag.skipped, /no resource changes, and \w{7} does not contain the deployed commit/);
  assert.equal(git(dir, 'rev-parse', 'cgy/deployed/dev').trim(), onMain);
  // Shared by every clone: recorded, the side branch would look like the deploy, and main as if it lacked it.
  assert.equal(result.deployRecord.skipped, result.deployedTag.skipped);
  assert.match(record()?.description ?? '', new RegExp(`commit=${onMain}\\.`));

  // --allow-older takes this commit as the deployed one.
  const allowed = JSON.parse((await runCli(['--json', 'apply', '--yes', '--allow-older'], { cwd: dir, env })).stdout);
  const side = git(dir, 'rev-parse', 'HEAD').trim();
  assert.equal(allowed.deployedTag.commit, side);
  assert.deepEqual(allowed.deployRecord, { commit: side, written: true });
});

test('with nothing to apply in a shallow clone that cannot tell, the deployed tag stays; with the history it moves', async () => {
  const origin = await deployed();
  const deployedAt = git(origin, 'rev-parse', 'cgy/deployed/dev').trim();
  for (const n of ['1', '2']) {
    writeFileSync(join(origin, `notes-${n}.md`), n);
    git(origin, 'add', '.');
    git(origin, 'commit', '-qm', `docs ${n}`);
  }
  // A hand-made pipeline: the newest commit and the tag, not the commits between them.
  const clone = join(mkdtempSync(join(tmpdir(), 'cgy-shallow-')), 'clone');
  git(origin, 'clone', '-q', '--depth', '1', `file://${origin}`, clone);
  git(clone, 'fetch', '-q', '--depth', '1', 'origin', 'tag', 'cgy/deployed/dev');

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: clone, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const skipped = JSON.parse(r.stdout).deployedTag.skipped;
  assert.match(skipped, /^no resource changes, and this shallow clone cannot tell whether \w{7} contains the deployed commit \w{7} \(fetch the history: git fetch --unshallow/);
  assert.doesNotMatch(skipped, /does not contain/);
  assert.equal(git(clone, 'rev-parse', 'cgy/deployed/dev').trim(), deployedAt);

  git(clone, 'fetch', '-q', '--unshallow');
  const moved = await runCli(['--json', 'apply', '--yes'], { cwd: clone, env });
  assert.equal(JSON.parse(moved.stdout).deployedTag.commit, git(clone, 'rev-parse', 'HEAD').trim());
});

test('apply of uncommitted changes removes the deployed tag: what is deployed is not a commit', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Not committed.');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).deployedTag.removed, true);
  assert.equal(git(dir, 'tag', '--list', 'cgy/deployed/dev'), '');
  // The environment says the same to every clone.
  assert.deepEqual(JSON.parse(r.stdout).deployRecord, { commit: null, written: true });
  assert.match(record()?.description ?? '', /^cgy deploy: env=dev commit=none\./);
  const plan = await runCli(['--json', 'plan'], { cwd: dir, env });
  assert.equal(JSON.parse(plan.stdout).drift.checked, false);
  assert.match(JSON.parse(plan.stdout).drift.reason, /the last apply to 'dev' did not deploy a commit/);

  // The next apply from a clean commit records it again.
  git(dir, 'commit', '-qam', 'commit it');
  const clean = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(clean.stdout).deployRecord, { commit: git(dir, 'rev-parse', 'HEAD').trim(), written: true });
});

// --- the deploy record: the deployed commit, kept in the environment ---------------------

test('apply records the deployed commit in the environment; pull does not count the record as a resource', async () => {
  const dir = await deployed();
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  assert.equal(fake.lexicons.length, 1);
  assert.equal(record()?.description, `cgy deploy: env=dev commit=${head}. Written by 'cgy apply': the commit last deployed here. Do not edit or delete.`);

  // Applying the same commit again does not write it again.
  const again = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(again.stdout).deployRecord, { commit: head, written: false });
  assert.equal(fake.lexicons.length, 1);

  // A lexicon of the project's own is not managed; the record is not listed.
  fake.lexicons.push({ _id: '2'.repeat(24), name: 'Countries', description: '', referenceId: 'countries' });
  const pulled = await runCli(['--json', 'pull', '--dry-run'], { cwd: dir, env });
  assert.equal(JSON.parse(pulled.stdout).notManaged.lexicon, 1);

  // The deploy time to the minute, with the committer's offset.
  const status = await runCli(['status'], { cwd: dir, env });
  assert.match(status.stdout, new RegExp(`^Deployed {5}${head.slice(0, 7)} .* \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} [+-]\\d{2}:\\d{2}\\)`, 'm'));

  const text = await runCli(['apply', '--yes'], { cwd: dir, env });
  // The record already names the commit: one line says so, not a second "recorded" line.
  assert.match(text.stdout, new RegExp(`'dev' already matches the files \\(${head.slice(0, 7)}, its deployed commit\\)\\.`));
  assert.doesNotMatch(text.stdout, /Recorded /);
  // The pushed tag still has a purpose: it keeps the commit on the remote, where other clones fetch it.
  assert.match(text.stdout, /push it: git push -f origin cgy\/deployed\/dev/);
});

test('apply without --yes writes nothing to the environment, the deploy record included', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  // A new commit whose files match the environment: nothing to apply, so apply does not ask for --yes.
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'no change to the resources');
  const second = git(dir, 'rev-parse', 'HEAD').trim();

  const r = await runCli(['--json', 'apply'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).deployRecord, { skipped: 'apply writes it only with --yes' });
  assert.match(record()?.description ?? '', new RegExp(`commit=${first}\\.`), 'the record still names the first commit');
  assert.match((await runCli(['apply'], { cwd: dir, env })).stdout, /Deploy record of 'dev' not written: apply writes it only with --yes\./);

  const yes = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(yes.stdout).deployRecord, { commit: second, written: true });
});

test('a file outside the resource folders does not make the deploy "not a commit" in the record', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second');
  const second = git(dir, 'rev-parse', 'HEAD').trim();
  // Not deployed, so it does not change what the commit is.
  writeFileSync(join(dir, 'notes.txt'), 'untracked');

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).deployRecord, { commit: second, written: true });
  // Every clone checks drift against that commit.
  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.checked, drift.base?.commit], [true, second]);
});

test('an apply that does not converge does not move the deploy record', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second');
  // The platform does not keep the change: the verification's export has the old text again.
  let exports = 0;
  fake.onExport = () => {
    if (++exports === 2) changeSkillInCognigy('Not what was applied.');
  };
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1, r.stdout + r.stderr);
  // One document: the error, with the result of the apply.
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.result.deployRecord, { skipped: 'the environment still differs from the files' });
  assert.equal(out.error.code, 'apply.not_converged');
  assert.match(record()?.description ?? '', new RegExp(`commit=${first}\\.`), 'the base every clone shares did not move');
});

test('apply does not overwrite a deploy record that another deploy wrote while it ran', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'no change to the resources');
  // Another clone deploys and records its commit after this apply read the record.
  const other = 'b'.repeat(40);
  fake.onExport = () => {
    const r = record();
    if (r) r.description = r.description.replace(first, other);
  };
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).deployRecord, { skipped: 'the deploy record changed during this apply (it now names bbbbbbb): not overwritten' });
  assert.match(record()?.description ?? '', new RegExp(`commit=${other}\\.`), 'the other deploy’s record stays');

  // The same in text, with a warning: the record now names another commit again, written during this apply.
  const third = 'c'.repeat(40);
  fake.onExport = () => {
    const rec = record();
    if (rec) rec.description = rec.description.replace(other, third);
  };
  const text = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(text.exitCode, 0, text.stdout + text.stderr);
  assert.match(text.stderr, /Warning: The deploy record of 'dev' changed while this apply ran \(it now names ccccccc\), probably by another deploy: it is left as it is\./);
});

test('a deploy record removed during an apply of uncommitted changes: the tag warning says that pull and drift have no base', async () => {
  const dir = await deployed();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Not committed.');
  // Someone removes the record (or another apply records a deploy that is not a commit) after this apply read it.
  fake.onExport = () => {
    fake.lexicons = [];
  };
  const r = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /Warning: The deploy record of 'dev' changed while this apply ran \(it was removed\)/);
  assert.match(r.stderr, /cgy\/deployed\/dev not set: uncommitted changes: what was deployed is not a commit\. Until an apply from a clean commit sets it, pull cannot merge/);
});

test('apply from uncommitted files with nothing to apply: the tag warning does not claim drift is unchecked while the record names a commit', async () => {
  const dir = await deployed();
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  // A comment in cognigy.yaml: not committed, but no resource changes.
  writeFileSync(join(dir, 'cognigy.yaml'), `${readFileSync(join(dir, 'cognigy.yaml'), 'utf8')}# a note\n`);
  const r = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /cgy\/deployed\/dev not set: uncommitted changes/);
  assert.doesNotMatch(r.stderr, /drift is not checked/);
  assert.match(record()?.description ?? '', new RegExp(`commit=${head}\\.`));
  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.checked, drift.base?.commit, drift.base?.source, 'tag' in drift.base], [true, head, 'environment', false], 'a recorded commit names no tag');

  // Without a record that names a commit, the warning says what is lost.
  fake.lexicons = [];
  const none = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.match(none.stderr, /pull cannot merge \(or name who changed what\) and drift is not checked/);
});

test('apply warns when the commit it records is not on a remote: other clones cannot read it', async () => {
  const dir = await deployed();
  const remote = mkdtempSync(join(tmpdir(), 'cgy-remote-'));
  git(remote, 'init', '-q', '--bare');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'main');
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second, not pushed');
  const second = git(dir, 'rev-parse', 'HEAD').trim();

  const r = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`^Warning: ${second.slice(0, 7)} is now recorded as the commit deployed to 'dev', and no branch of a remote has it: push it\\.`, 'm'));

  // Pushed: no warning.
  git(dir, 'push', '-q', 'origin', 'main');
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Third version.');
  git(dir, 'commit', '-qam', 'third');
  git(dir, 'push', '-q', 'origin', 'main');
  const pushed = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.deepEqual(JSON.parse(pushed.stdout).deployRecord, { commit: git(dir, 'rev-parse', 'HEAD').trim(), written: true });
  assert.doesNotMatch(pushed.stderr, /no branch of a remote has it/);
});

test('a clone without the deployed tag checks drift against the commit recorded in the environment', async () => {
  const dir = await deployed();
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  // The tags were not fetched.
  git(dir, 'tag', '-d', 'cgy/deployed/dev');
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Edited in git.');
  git(dir, 'commit', '-qam', 'edit the skill');
  changeSkillInCognigy('Edited in Cognigy.');

  const plan = await runCli(['--json', 'plan'], { cwd: dir, env });
  const drift = JSON.parse(plan.stdout).drift;
  assert.equal(drift.checked, true);
  assert.deepEqual([drift.base.commit, drift.base.source], [head, 'environment']);
  assert.deepEqual(
    drift.resources.map((r: { resource: string; overwritten: boolean }) => [r.resource, r.overwritten]),
    [['skills/refunds', true]],
  );
  assert.doesNotMatch((await runCli(['plan'], { cwd: dir, env })).stdout, /Compared with this clone's/);

  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 3, refused.stdout);
  assert.equal(JSON.parse(refused.stdout).error.code, 'apply.drift');
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'Edited in Cognigy.', 'nothing changed');

  const status = JSON.parse((await runCli(['--json', 'status'], { cwd: dir, env })).stdout);
  assert.deepEqual([status.deployed.commit, status.deployed.source, status.drift.checked], [head, 'environment', true]);

  // And pull merges on that commit: the two edits of the same lines conflict instead of one replacing the other.
  const pulled = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(pulled.exitCode, 1, pulled.stdout);
  assert.equal(JSON.parse(pulled.stdout).error.code, 'pull.conflicts');
});

test('a deployed tag that is behind does not count: the record in the environment decides', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const second = git(dir, 'rev-parse', 'HEAD').trim();
  // A clone whose tag was not moved by the fetch (git keeps a tag it has): it still names the first deploy.
  git(dir, 'tag', '-f', 'cgy/deployed/dev', first);

  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.checked, drift.base.commit, drift.resources.length], [true, second, 0], 'the deploy of the second commit is not drift');

  // The older-commit check uses it too.
  git(dir, 'checkout', '-q', first);
  const warned = await runCli(['apply'], { cwd: dir, env });
  assert.match(warned.stderr, new RegExp(`${first.slice(0, 7)} is older than the commit deployed to 'dev' \\(${second.slice(0, 7)}\\)`));
});

test('the recorded commit is not in this clone: plan and apply say to fetch it, pull merges from the last deploy the clone knows or refuses', async () => {
  const dir = await deployed();
  const missing = 'a'.repeat(40);
  const lexicon = record();
  assert.ok(lexicon);
  lexicon.description = `cgy deploy: env=dev commit=${missing}. Deployed from another clone.`;
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Edited in git.');
  git(dir, 'commit', '-qam', 'edit the skill');

  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.equal(drift.checked, false);
  assert.match(drift.reason, /^the commit deployed to 'dev' \(aaaaaaa, recorded in the environment\) is not in this clone: fetch it/);
  // The clone's own tag is not used in its place: it names another deploy.
  assert.ok(git(dir, 'tag', '--list', 'cgy/deployed/dev'));

  const shown = await runCli(['apply'], { cwd: dir, env });
  assert.match(shown.stderr, /^Warning: Drift not checked: the commit deployed to 'dev' \(aaaaaaa, recorded in the environment\) is not in this clone.*\n {2}This apply overwrites 1 and deletes 0/m);
  // Not "pull on a separate branch": a pull needs that commit too.
  assert.match(shown.stderr, /Fetch the deployed commit and run apply again\. If no remote has it/);
  assert.doesNotMatch(shown.stderr, /To see what was changed there/);

  // status names the commit the environment records, also without having it.
  const status = await runCli(['--json', 'status'], { cwd: dir, env });
  assert.deepEqual([JSON.parse(status.stdout).deployed, JSON.parse(status.stdout).deployRecord], [null, { commit: missing }]);
  assert.match((await runCli(['status'], { cwd: dir, env })).stdout, /^Deployed {5}aaaaaaa \(recorded in the environment; not in this clone\)$/m);

  // pull: the clone's tag is the last deploy it knows. Merging from it keeps the branch's edit.
  git(dir, 'reset', '-q', '--hard', 'cgy/deployed/dev');
  writeFileSync(join(dir, 'agents', 'acme-support', 'instructions.md'), 'The agent, edited in git.');
  git(dir, 'commit', '-qam', 'edit the agent');
  changeSkillInCognigy('Edited in Cognigy.');
  const merged = await runCli(['pull'], { cwd: dir, env });
  assert.equal(merged.exitCode, 0, merged.stdout + merged.stderr);
  assert.match(merged.stderr, /^Warning: The commit deployed to 'dev' \(aaaaaaa, recorded in the environment\) is not in this clone\. Merging from the last deploy this clone knows, \w{7} \(cgy\/deployed\/dev\)/m);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'Edited in Cognigy.');
  assert.equal(readFileSync(join(dir, 'agents', 'acme-support', 'instructions.md'), 'utf8'), 'The agent, edited in git.');

  // Without a tag there is nothing to merge from: pull refuses instead of writing over the branch.
  git(dir, 'tag', '-d', 'cgy/deployed/dev');
  changeSkillInCognigy('Edited in Cognigy again.');
  const pulled = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(pulled.exitCode, 1, pulled.stdout);
  const error = JSON.parse(pulled.stdout).error;
  assert.equal(error.code, 'pull.base_missing');
  assert.equal(error.details.deployed, missing);
  assert.match(error.hint, /If no remote has it \(it was deployed without a push, or its branch was deleted after a squash merge\), no fetch brings it back/);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'Edited in Cognigy.');
  assert.equal((await runCli(['pull', '--force'], { cwd: dir, env })).exitCode, 0);
});

test('a deploy that ends during a pull: the pull reads the environment again, and gives up when it keeps changing', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second');
  const second = git(dir, 'rev-parse', 'HEAD').trim();
  git(dir, 'checkout', '-q', '-b', 'work', first);

  // Another clone deploys the second commit while this pull exports: the record moves after the export started.
  const lexicon = record();
  assert.ok(lexicon);
  let exports = 0;
  fake.onExport = () => {
    if (++exports !== 1) return;
    changeSkillInCognigy('Second version.');
    lexicon.description = `cgy deploy: env=dev commit=${second}. Deployed from another clone.`;
  };
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(exports, 2, 'exported again');
  // Merged from the second commit: its deploy is not a change made in Cognigy, and nothing of it is taken back.
  assert.equal(JSON.parse(r.stdout).merge.base, second);

  // A record that moves on every read: nothing is written.
  let n = 0;
  fake.onExport = () => {
    lexicon.description = `cgy deploy: env=dev commit=${++n % 2 ? first : second}. Deployed from another clone.`;
  };
  const busy = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(busy.exitCode, 1, busy.stdout);
  assert.equal(JSON.parse(busy.stdout).error.code, 'pull.deploy_in_progress');
});

test('a deploy record that cannot be read: status and plan warn and use the tag, apply and pull stop', async () => {
  const dir = await deployed();
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  fake.lexiconReadStatus = 400;

  const plan = await runCli(['plan'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stderr);
  assert.match(plan.stderr, /^Warning: The deploy record of 'dev' could not be read \(.*400.*\): this clone's cgy\/deployed\/dev tag is used instead, which can be behind\./m);
  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.checked, drift.base.commit, drift.base.source], [true, head, 'tag']);

  const status = await runCli(['--json', 'status'], { cwd: dir, env });
  assert.equal(status.exitCode, 0, status.stdout + status.stderr);
  assert.deepEqual([JSON.parse(status.stdout).deployed.commit, JSON.parse(status.stdout).deployed.source], [head, 'tag']);
  assert.match((await runCli(['status'], { cwd: dir, env })).stderr, /The deploy record of 'dev' could not be read/);

  // What changes the environment or the branch does not go on with a tag that may be behind.
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 1);
  assert.equal((await runCli(['pull'], { cwd: dir, env })).exitCode, 1);
});

test('an environment without a deploy record (deployed by a version that only set the tag): the tag is the base, and apply writes the record', async () => {
  const dir = await deployed();
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  fake.lexicons = [];
  changeSkillInCognigy('Edited in Cognigy.');

  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.checked, drift.base.commit, drift.base.source, drift.resources.length], [true, head, 'tag', 1]);
  assert.match((await runCli(['plan'], { cwd: dir, env })).stdout, /Compared with this clone's cgy\/deployed\/dev tag, not with a deploy record in the environment/);

  const r = await runCli(['--json', 'apply', '--yes', '--discard-drift'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).deployRecord, { commit: head, written: true });
  assert.match(record()?.description ?? '', new RegExp(`commit=${head}\\.`));
});

test('a key that may not use lexicons: the tag is the base as before, and apply warns that the commit is not recorded', async () => {
  fake.lexiconsForbidden = true;
  try {
    const dir = await deployed();
    const head = git(dir, 'rev-parse', 'HEAD').trim();
    assert.equal(fake.lexicons.length, 0);
    const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
    assert.deepEqual([drift.checked, drift.base.commit, drift.base.source], [true, head, 'tag']);

    writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
    git(dir, 'commit', '-qam', 'second');
    const r = await runCli(['apply', '--yes'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stderr, /^Warning: The deployed commit was not recorded in 'dev': .*403.*their own tag/m);
    assert.match(r.stdout, /Tagged \w{7} as cgy\/deployed\/dev; push it: git push -f origin cgy\/deployed\/dev$/m);
    assert.match(r.stdout, /Deploy record of 'dev' not written/);
  } finally {
    fake.lexiconsForbidden = false;
  }
});

test('the record cannot be written after an apply: a warning, and the next apply records the commit', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Second version.');
  git(dir, 'commit', '-qam', 'second');
  const second = git(dir, 'rev-parse', 'HEAD').trim();
  fake.lexiconWritesFail = true;
  try {
    const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    assert.match(JSON.parse(r.stdout).deployRecord.skipped, /lexicons/);
    assert.match(record()?.description ?? '', new RegExp(`commit=${first}\\.`));
  } finally {
    fake.lexiconWritesFail = false;
  }
  // The record is one deploy behind: that deploy is in this branch, so it does not block (SPEC.md §9).
  const again = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(again.exitCode, 0, again.stdout + again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).deployRecord, { commit: second, written: true });
});

/** A cgy version without the record deploys `text` to the skill: the environment and this clone's tag move, the record does not. */
function deployOnlyTag(dir: string, text: string, message: string): string {
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), text);
  git(dir, 'commit', '-qam', message);
  const commit = git(dir, 'rev-parse', 'HEAD').trim();
  changeSkillInCognigy(text);
  git(dir, 'tag', '-f', 'cgy/deployed/dev', commit);
  return commit;
}

/** Someone creates a tool in Cognigy. */
function createToolInCognigy(): void {
  const tool = fake.state?.find((d) => d.type === 'aiAgentV2Tool');
  assert.ok(tool);
  fake.state?.push({ ...tool, key: 'aiAgentV2Tool:made-in-cognigy', doc: { ...tool.doc, name: 'made_in_cognigy', referenceId: 'made-in-cognigy' } });
}

test('a deploy that moved only the tag: the tag counts when the environment has its changes, also with later changes in Cognigy', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  const second = deployOnlyTag(dir, 'Second version.', 'second');

  const plan = await runCli(['--json', 'plan'], { cwd: dir, env });
  const drift = JSON.parse(plan.stdout).drift;
  assert.deepEqual([drift.checked, drift.base.commit, drift.base.source, drift.recorded, drift.resources.length], [true, second, 'tag', first, 0]);
  const note = new RegExp(`The deploy record names ${first.slice(0, 7)}; the environment has the changes of ${second.slice(0, 7)}, this clone's cgy/deployed/dev tag`);
  assert.match((await runCli(['plan'], { cwd: dir, env })).stdout, note);
  assert.match((await runCli(['plan', '--format', 'markdown'], { cwd: dir, env })).stdout, note, 'the pull request comment has the note too');

  // status names the commit the environment is, with the record's.
  const status = JSON.parse((await runCli(['--json', 'status'], { cwd: dir, env })).stdout);
  assert.deepEqual([status.deployed.commit, status.deployRecord.commit, status.drift.checked, status.drift.resources.length], [second, first, true, 0]);
  assert.match((await runCli(['status'], { cwd: dir, env })).stdout, new RegExp(`^Deployed {5}${second.slice(0, 7)} .*the deploy record names ${first.slice(0, 7)}`, 'm'));

  // A later change in Cognigy to another resource does not hand the decision back to the record: it is drift against the tag's commit.
  createToolInCognigy();
  const later = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([later.base.commit, later.recorded, later.resources.map((r: { resource: string; change: string }) => `${r.resource} ${r.change}`)], [second, first, ['tools/made-in-cognigy created']]);
});

test('a deploy that moved only the tag: renames are one resource, so a tool renamed again in Cognigy does not hand the decision back to the record', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  // The tag's commit changes the skill and renames the tool; afterwards the tool is renamed again in Cognigy.
  execFileSync('git', ['mv', 'tools/lookup-order', 'tools/find-order'], { cwd: dir });
  const toolFile = join(dir, 'tools', 'find-order', 'tool.yaml');
  writeFileSync(toolFile, readFileSync(toolFile, 'utf8').replace('name: lookup_order', 'name: find_order'));
  const second = deployOnlyTag(dir, 'Tagged.', 'change the skill, rename the tool');
  fake.state = (fake.state ?? []).map((d): NormalizedDoc => (d.type === 'aiAgentV2Tool' ? { ...d, doc: { ...d.doc, name: 'third_name' } } : d));

  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.base.commit, drift.recorded, drift.resources.map((r: { resource: string; change: string }) => `${r.resource} ${r.change}`)], [second, first, ['tools/third-name renamed']]);
});

test('a deploy that moved only the tag: pull decides without the variables of the overrides (it needs no deployment secrets)', async () => {
  const dir = await deployed();
  const config = join(dir, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + 'overrides:\n  dev:\n    skills/refunds/skill.yaml:\n      description: ${env:REFUNDS_DESCRIPTION}\n');
  git(dir, 'commit', '-qam', 'override the description');
  const withSecret = { ...env, REFUNDS_DESCRIPTION: 'Refunds in dev' };
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env: withSecret })).exitCode, 0);
  const tagged = deployOnlyTag(dir, 'Tagged.', 'tagged');

  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).merge.base, tagged);
});

test('a tag left over from before an older commit was applied does not count: the environment does not have its changes', async () => {
  const dir = await deployed();
  const config = join(dir, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '    protected: true\n');
  git(dir, 'commit', '-qam', 'protect dev');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const protectedAt = git(dir, 'rev-parse', 'HEAD').trim();
  // This clone's tag names a newer commit, but the environment is still the recorded one (the other clone went back, or never deployed it).
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Never deployed.');
  git(dir, 'commit', '-qam', 'never deployed');
  git(dir, 'tag', '-f', 'cgy/deployed/dev', 'HEAD');
  git(dir, 'checkout', '-q', protectedAt);

  const drift = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout).drift;
  assert.deepEqual([drift.base.commit, drift.base.source, drift.recorded, drift.resources.length], [protectedAt, 'environment', undefined, 0]);
  // The pipeline applies the recorded commit again: not refused as older than the leftover tag.
  const again = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(again.exitCode, 0, again.stdout + again.stderr);
});

test('a deploy that moved only the tag: a protected environment refuses a commit older than the tag\'s, as before the record', async () => {
  const dir = await deployed();
  const config = join(dir, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '    protected: true\n');
  git(dir, 'commit', '-qam', 'protect dev');
  assert.equal((await runCli(['apply', '--yes'], { cwd: dir, env })).exitCode, 0);
  const recorded = git(dir, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Between.');
  git(dir, 'commit', '-qam', 'between');
  const between = git(dir, 'rev-parse', 'HEAD').trim();
  const tagged = deployOnlyTag(dir, 'Tagged.', 'tagged');

  // An old pipeline run for the commit in between, started again. Its history has the record's commit, not the tag's.
  git(dir, 'checkout', '-q', between);
  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 1, refused.stdout + refused.stderr);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'apply.older_commit');
  assert.deepEqual([error.details.head, error.details.deployed], [between, tagged]);
  assert.equal(fake.state?.find((d) => d.type === 'aiAgentV2Skill')?.doc.instructions, 'Tagged.', 'nothing changed');
  assert.match(record()?.description ?? '', new RegExp(`commit=${recorded}\\.`), 'the record did not move');

  // From the tag's commit, the next apply records it.
  git(dir, 'checkout', '-q', tagged);
  const fixed = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(fixed.exitCode, 0, fixed.stdout + fixed.stderr);
  assert.deepEqual(JSON.parse(fixed.stdout).deployRecord, { commit: tagged, written: true });
});

test('a deploy that moved only the tag: pull merges from the tag\'s commit and keeps a revert made in git', async () => {
  const dir = await deployed();
  const original = readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8');
  const tagged = deployOnlyTag(dir, 'Deployed by the tag.', 'tagged');
  // The team reverts the skill in git; not deployed yet.
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), original);
  git(dir, 'commit', '-qam', 'revert the skill');

  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.merge.base, tagged);
  assert.deepEqual([result.added, result.changed, result.deleted], [[], [], []]);
  assert.equal(readFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'utf8'), original, 'the revert stays');
});
