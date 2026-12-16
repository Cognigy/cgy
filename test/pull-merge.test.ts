import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { MANAGED_ROOTS } from '../src/project/files.js';
import { normalizePackage, type NormalizedDoc } from '../src/project/normalize.js';
import { writeFileSet } from '../src/project/writer.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage, sampleProjectFiles } from './fixtures/package.js';
import { runCli } from './helpers.js';

// Three-way pull (SPEC.md §9): the environment's changes since the deployed
// commit are merged into the branch with git.

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.changedBy = {};
  fake.users = {};
  fake.usersForbidden = false;
  fake.requests = [];
});
const env = { CGY_DEV_API_KEY: KEY };

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}

/**
 * A repository whose files match the fake, deployed (tagged) with apply.
 * `sub`: the project lives in this subfolder of the repository.
 */
async function deployed(options: { sub?: string; overrides?: string } = {}): Promise<{ repo: string; dir: string }> {
  const repo = mkdtempSync(join(tmpdir(), 'cgy-pull-merge-'));
  const dir = options.sub ? join(repo, options.sub) : repo;
  mkdirSync(dir, { recursive: true });
  writeFileSet(dir, sampleProjectFiles(), MANAGED_ROOTS);
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n${options.overrides ?? ''}`,
  );
  git(repo, 'init', '-q', '-b', 'main');
  // pull commits the merge: the repository needs an identity (CI runners often have none).
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'README.md'), 'not managed by cgy\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  return { repo, dir };
}

function inCognigy(type: string, change: (doc: Record<string, unknown>) => Record<string, unknown>): void {
  fake.state = (fake.state ?? []).map((d): NormalizedDoc => (d.type === type ? { ...d, doc: change(d.doc) } : d));
}

const read = (dir: string, p: string) => readFileSync(join(dir, p), 'utf8');

test('pull merges the changes made in Cognigy with the changes made in the branch', async () => {
  const { repo, dir } = await deployed();
  // The branch changes the agent's instructions; Cognigy changes the skill's.
  writeFileSync(join(dir, 'agents/acme-support/instructions.md'), 'Edited in git.');
  git(repo, 'commit', '-qam', 'edit the agent');
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, instructions: 'Edited in the UI.' }));

  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mode, 'merge');
  assert.equal(out.merge.baseInBranch, true);
  assert.deepEqual([out.added, out.changed, out.deleted], [[], ['skills/refunds/instructions.md'], []]);

  assert.equal(read(dir, 'agents/acme-support/instructions.md'), 'Edited in git.', "the branch's change survives");
  assert.equal(read(dir, 'skills/refunds/instructions.md'), 'Edited in the UI.', "Cognigy's change arrives");
  assert.equal(git(repo, 'status', '--porcelain'), '', 'committed');
  const parents = git(repo, 'log', '-1', '--format=%P').trim().split(' ');
  assert.equal(parents.length, 2, 'a merge commit');
  assert.match(git(repo, 'log', '-1', '--format=%s').trim(), /^Merge the changes in dev since [0-9a-f]{7} \(cgy pull\)$/);
  assert.match(git(repo, 'log', '-1', '--format=%s', parents[1] as string).trim(), /^cgy pull dev: 'Acme' as of /);
  assert.equal(read(repo, 'README.md'), 'not managed by cgy\n');

  // A second pull: the branch has the changes already, so there is no empty merge commit.
  const merged = git(repo, 'rev-parse', 'HEAD');
  const again = await runCli(['pull'], { cwd: dir, env });
  assert.equal(again.exitCode, 0, again.stderr);
  assert.match(again.stdout, /This branch already has the changes in 'Acme' \(dev\) since the deploy of [0-9a-f]{7}\./);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), merged);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('pull with nothing changed in Cognigy since the deploy changes nothing', async () => {
  const { repo, dir } = await deployed();
  const head = git(repo, 'rev-parse', 'HEAD');
  const r = await runCli(['pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /No changes in 'Acme' \(dev\) since the deploy of [0-9a-f]{7}\./);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
});

test('the same file changed on both sides is a git conflict (exit 1), left for the user to resolve', async () => {
  const { repo, dir } = await deployed();
  writeFileSync(join(dir, 'skills/refunds/instructions.md'), 'Edited in git.');
  git(repo, 'commit', '-qam', 'edit the skill');
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, instructions: 'Edited in the UI.' }));

  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  const error = JSON.parse(r.stdout).error;
  assert.equal(error.code, 'pull.conflicts');
  assert.deepEqual(error.details.conflicts, ['skills/refunds/instructions.md']);
  assert.match(error.hint, /git merge --abort/);
  assert.match(read(dir, 'skills/refunds/instructions.md'), /<<<<<<<[\s\S]*Edited in git\.[\s\S]*Edited in the UI\./);
  assert.ok(existsSync(join(repo, '.git', 'MERGE_HEAD')), 'the merge is in progress');
});

test('a resource deleted in Cognigy is deleted in the branch; one added there arrives', async () => {
  const { repo, dir } = await deployed();
  fake.state = (fake.state ?? []).filter((d) => d.type !== 'aiAgentV2Persona');
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.ok(!existsSync(join(dir, 'personas/acme')));
  assert.deepEqual(JSON.parse(r.stdout).deleted.filter((p: string) => p.startsWith('personas/')).length > 0, true);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('a project in a subfolder of the repository', async () => {
  const { repo, dir } = await deployed({ sub: 'bots/support' });
  writeFileSync(join(dir, 'agents/acme-support/instructions.md'), 'Edited in git.');
  git(repo, 'commit', '-qam', 'edit the agent');
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, instructions: 'Edited in the UI.' }));
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).changed, ['skills/refunds/instructions.md']);
  assert.equal(read(dir, 'skills/refunds/instructions.md'), 'Edited in the UI.');
  assert.equal(read(dir, 'agents/acme-support/instructions.md'), 'Edited in git.');
  assert.ok(!existsSync(join(repo, 'skills')), 'nothing written at the repository root');
});

test('a project in a subfolder: a resource deleted or renamed in Cognigy leaves no files behind', async () => {
  const { repo, dir } = await deployed({ sub: 'bots/support' });
  fake.state = (fake.state ?? []).filter((d) => d.type !== 'aiAgentV2Persona');
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, name: 'returns' }));
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.ok(!existsSync(join(dir, 'personas/acme')), 'the deleted persona is gone');
  assert.ok(!existsSync(join(dir, 'skills/refunds')), 'the old folder of the renamed skill is gone');
  assert.ok(existsSync(join(dir, 'skills/returns/skill.yaml')));
  assert.ok(JSON.parse(r.stdout).deleted.includes('personas/acme/persona.yaml'));
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test("overridden fields keep the deployed commit's value: the environment's value is no change", async () => {
  const { repo, dir } = await deployed({ overrides: 'overrides:\n  dev:\n    skills/refunds/skill.yaml:\n      description: Refunds in dev\n' });
  const head = git(repo, 'rev-parse', 'HEAD');
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).merge.commit, undefined, 'nothing to merge');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.match(read(dir, 'skills/refunds/skill.yaml'), /description: Refunds\n/);
});

test('pull --force writes the environment over the files without merging', async () => {
  const { repo, dir } = await deployed();
  writeFileSync(join(dir, 'skills/refunds/instructions.md'), 'Uncommitted.');
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, instructions: 'Edited in the UI.' }));
  const refused = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(refused.exitCode, 1);
  assert.equal(JSON.parse(refused.stdout).error.code, 'pull.dirty');

  const r = await runCli(['--json', 'pull', '--force'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).mode, 'write');
  assert.equal(read(dir, 'skills/refunds/instructions.md'), 'Edited in the UI.');
  assert.match(git(repo, 'status', '--porcelain'), /skills\/refunds\/instructions\.md/, 'not committed');
});

// pull.authors (default true): the environment's changes are committed as the people who made them.
const JANE = 'a'.repeat(24);
const MAX = 'b'.repeat(24);

function twoPeopleChangeThings(): void {
  fake.users = { [JANE]: { name: 'Jane Doe', email: 'jane@example.com' }, [MAX]: { name: 'Max Muster', email: 'max@example.com' } };
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, instructions: 'Edited by Jane.' }));
  inCognigy('aiAgentV2', (d) => ({ ...d, localizedData: (d.localizedData as Array<Record<string, unknown>>).map((l) => ({ ...l, instructions: 'Edited by Max.' })) }));
  fake.state = (fake.state ?? []).filter((d) => d.type !== 'aiAgentV2Persona');
  fake.changedBy = { 'skill-ref': { by: JANE, at: 1795000000 }, 'agent-ref': { by: MAX, at: 1795000100 } };
}

const authorsOf = (repo: string, range: string) =>
  git(repo, 'log', '--reverse', '--no-merges', '--format=%an <%ae> %at|%s', range)
    .trim()
    .split('\n');

test('pull commits the changes as the Cognigy users who made them, oldest first; deletes come last', async () => {
  const { repo, dir } = await deployed();
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  twoPeopleChangeThings();
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(
    out.authors.map((a: { name: string; email?: string; files: string[] }) => [a.name, a.email, a.files.length > 0]),
    [['Jane Doe', 'jane@example.com', true], ['Max Muster', 'max@example.com', true], ['(unattributed)', undefined, true]],
  );
  assert.deepEqual(out.authors[0].files, ['skills/refunds/instructions.md']);
  assert.ok(out.authors[1].files.includes('agents/acme-support/instructions.md'));
  assert.ok(out.authors[2].files.every((p: string) => p.startsWith('personas/')));

  const commits = authorsOf(repo, `${head}..HEAD`);
  assert.equal(commits.length, 3);
  assert.match(commits[0] as string, /^Jane Doe <jane@example\.com> 1795000000\|cgy pull dev: changes by Jane Doe in 'Acme'$/);
  assert.match(commits[1] as string, /^Max Muster <max@example\.com> 1795000100\|cgy pull dev: changes by Max Muster in 'Acme'$/);
  assert.match(commits[2] as string, /^Test <test@example\.com> \d+\|cgy pull dev: other changes in 'Acme'/);
  assert.equal(git(repo, 'log', '-1', '--no-merges', '--format=%cn', 'HEAD').trim(), 'Test', 'the committer is whoever ran cgy');
  assert.match(git(dir, 'blame', '--porcelain', 'skills/refunds/instructions.md'), /author Jane Doe/);
  assert.equal(read(dir, 'skills/refunds/instructions.md'), 'Edited by Jane.');
  assert.ok(!existsSync(join(dir, 'personas/acme')));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const merged = git(repo, 'rev-parse', 'HEAD');
  const again = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(JSON.parse(again.stdout).merge.alreadyMerged, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), merged, 'a second pull commits nothing');
});

test('when the key cannot read users, commits name them by user id and pull warns once', async () => {
  const { repo, dir } = await deployed();
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  twoPeopleChangeThings();
  fake.usersForbidden = true;
  const r = await runCli(['pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(r.stderr.match(/cannot read the names of Cognigy users/g)?.length, 1);
  const commits = authorsOf(repo, `${head}..HEAD`);
  assert.match(commits[0] as string, new RegExp(`^Cognigy user ${JANE} <${JANE}@users\\.cognigy\\.invalid>`));
  assert.match(r.stdout, /Committed as the people who made the changes in Cognigy: Cognigy user a+ \(1 file\)/);
});

test('pull.authors: false commits the changes as one commit by whoever runs cgy', async () => {
  const { repo, dir } = await deployed();
  writeFileSync(join(dir, 'cognigy.yaml'), `${read(dir, 'cognigy.yaml')}pull:\n  authors: false\n`);
  git(repo, 'commit', '-qam', 'no authors');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  twoPeopleChangeThings();
  const r = await runCli(['--json', 'pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).authors, undefined);
  const commits = authorsOf(repo, `${head}..HEAD`);
  assert.equal(commits.length, 1);
  assert.match(commits[0] as string, /^Test <test@example\.com> \d+\|cgy pull dev: 'Acme' as of /);
  assert.ok(!fake.requests.some((q) => q.includes('/users/')), 'no user lookups');
});

test('status reports what changed in Cognigy since the deploy', async () => {
  const { dir } = await deployed();
  const clean = JSON.parse((await runCli(['--json', 'status'], { cwd: dir, env })).stdout);
  assert.deepEqual(clean.drift, { checked: true, resources: [] });
  inCognigy('aiAgentV2Skill', (d) => ({ ...d, instructions: 'Edited in the UI.' }));
  const r = await runCli(['status'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /^Drift {8}1 changed in Cognigy since the deploy: skills\/refunds \(changed\)\. Pull them into git \(cgy pull\)/m);
});
