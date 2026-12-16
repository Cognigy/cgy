import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { currentRelease, endpointsInScope, missingConnections, movedFrom, overrideDifferences, prunable, releaseDescription, releaseName, releaseScope, releasesOf, rollbackTarget, unpromoted } from '../src/project/release.js';
import { normalizePackage, type NormalizedDoc } from '../src/project/normalize.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

// --- pure ---------------------------------------------------------------------------

const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);
const snap = (id: string, env: string, commit: string, createdAt: number) => ({ _id: id, name: `cgy ${env} ${commit.slice(0, 7)} x`, description: releaseDescription(env, commit, 'subject'), createdAt });
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

test('releaseName: only characters snapshot names allow, the commit and a timestamp', () => {
  const name = releaseName('prod', C1, new Date('2026-11-29T12:05:33Z'));
  assert.equal(name, 'cgy prod 1111111 20261129-1205');
  assert.match(name, /^[A-Za-z0-9 ._-]+$/);
});

test('releasesOf: only this environment’s release snapshots, oldest first', () => {
  const all = [snap('b', 'prod', C2, 20), snap('a', 'prod', C1, 10), snap('s', 'staging', C1, 5), { _id: 'm', name: 'manual', description: 'made in the UI', createdAt: 1 }];
  assert.deepEqual(releasesOf(all, 'prod').map((r) => [r._id, r.commit]), [['a', C1], ['b', C2]]);
});

test('endpointsInScope: all, or the configured names; unknown names are an error', () => {
  const eps = [{ _id: '1', name: 'Webchat', entrypoint: 'p', overrideSnapshotConnections: false }, { _id: '2', name: 'REST', entrypoint: 'p', overrideSnapshotConnections: false }];
  assert.equal(endpointsInScope(eps, undefined, 'prod').length, 2);
  assert.deepEqual(endpointsInScope(eps, ['REST'], 'prod').map((e) => e.name), ['REST']);
  assert.equal(codeOf(() => endpointsInScope(eps, ['Nope'], 'prod')), 'release.unknown_endpoint');
  assert.equal(codeOf(() => endpointsInScope([], undefined, 'prod')), 'release.no_endpoints');
});

test('releaseScope: candidate endpoints apart from the customer endpoints', () => {
  const ep = (name: string) => ({ _id: name, name, entrypoint: 'p', overrideSnapshotConnections: false });
  const eps = [ep('Webchat'), ep('Voice'), ep('Webchat Test')];
  const names = (x: { name: string }[]) => x.map((e) => e.name);
  assert.deepEqual(names(releaseScope(eps, {}, 'prod').customer), ['Webchat', 'Voice', 'Webchat Test']);
  const scoped = releaseScope(eps, { candidate: ['Webchat Test'] }, 'prod');
  assert.deepEqual([names(scoped.customer), names(scoped.candidate)], [['Webchat', 'Voice'], ['Webchat Test']], 'customers: all but the candidates');
  assert.deepEqual(names(releaseScope(eps, { endpoints: ['Webchat'], candidate: ['Webchat Test'] }, 'prod').customer), ['Webchat']);
  assert.equal(codeOf(() => releaseScope(eps, { candidate: ['Nope'] }, 'prod')), 'release.unknown_endpoint');
  assert.equal(codeOf(() => releaseScope([ep('Webchat Test')], { candidate: ['Webchat Test'] }, 'prod')), 'release.no_endpoints');
});

test('unpromoted: a staged candidate customers never had', () => {
  const [a, b] = releasesOf([snap('a', 'prod', C1, 10), snap('b', 'prod', C2, 20)], 'prod');
  assert.equal(unpromoted(b, a)?._id, 'b', 'newer than the live release: never promoted');
  assert.equal(unpromoted(b, undefined)?._id, 'b', 'customers on the project');
  assert.equal(unpromoted(a, a), undefined, 'promoted');
  assert.equal(unpromoted(a, b), undefined, 'older than the live release (rolled back): it was promoted once');
  assert.equal(unpromoted(undefined, a), undefined);
});

test('currentRelease and rollbackTarget', () => {
  const releases = releasesOf([snap('a', 'prod', C1, 10), snap('b', 'prod', C2, 20)], 'prod');
  const on = (id: string) => [{ _id: '1', name: 'Webchat', entrypoint: id, overrideSnapshotConnections: false }];
  assert.equal(currentRelease(on('b'), releases, 'prod')?._id, 'b');
  assert.equal(currentRelease(on('project'), releases, 'prod'), undefined);
  assert.equal(codeOf(() => currentRelease([...on('a'), { _id: '2', name: 'REST', entrypoint: 'b', overrideSnapshotConnections: false }], releases, 'prod')), 'release.mixed');

  assert.equal(rollbackTarget(releases, releases[1], undefined, 'prod')._id, 'a');
  assert.equal(rollbackTarget(releases, releases[1], '1111', 'prod')._id, 'a', 'by commit prefix');
  assert.equal(codeOf(() => rollbackTarget(releases, releases[0], undefined, 'prod')), 'rollback.no_previous');
  assert.equal(codeOf(() => rollbackTarget(releases, undefined, undefined, 'prod')), 'rollback.no_release');
  assert.equal(codeOf(() => rollbackTarget(releases, undefined, 'ffff', 'prod')), 'rollback.not_found');
});

test('prunable: all but the newest `keep`, never in use, never protected', () => {
  const releases = releasesOf([1, 2, 3, 4, 5].map((n) => snap(`s${n}`, 'prod', C1, n)), 'prod');
  assert.deepEqual(prunable(releases, 3, new Set()).map((r) => r._id), ['s1', 's2']);
  assert.deepEqual(prunable(releases, 3, new Set(['s1'])).map((r) => r._id), ['s2'], 'in use by an endpoint');
  assert.deepEqual(prunable(releases, 3, new Set(), new Set(['s2'])).map((r) => r._id), ['s1']);
});

// --- through the CLI, against the fake API -------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
const env = { CGY_DEV_API_KEY: KEY };
const endpoint = (): Record<string, unknown> => ({
  _id: 'e'.repeat(24),
  name: 'Support REST',
  channel: 'rest',
  targetType: 'agent',
  agentId: 'agent-ref',
  flowId: '',
  localeId: 'locale-ref-en',
  URLToken: 'token',
  entrypoint: PROJECT_ID,
  active: true,
  settings: {},
  transformer: { transformer: '', abortOnError: false },
});
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.endpoints = [endpoint()];
  fake.snapshots = [];
  fake.snapshotLimit = 4;
});

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}
async function deployed(keep?: number): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-release-'));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n${keep ? `    release:\n      keep: ${keep}\n` : ''}`,
  );
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.com');
  assert.equal((await runCli(['pull'], { cwd: dir, env })).exitCode, 0);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  return dir;
}
/** A change in git, applied: the next deployed commit. */
async function deployChange(dir: string, text: string): Promise<string> {
  writeFileSync(join(dir, 'skills/refunds/instructions.md'), text);
  git(dir, 'commit', '-qam', text);
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  return git(dir, 'rev-parse', 'HEAD').trim();
}
const serving = () => String(fake.endpoints[0]?.entrypoint);

test('release needs a deployed commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-release-'));
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.stdout).error.code, 'release.not_deployed');
});

test('release snapshots the deployed commit and switches the endpoints; again changes nothing', async () => {
  const dir = await deployed();
  const commit = git(dir, 'rev-parse', 'HEAD').trim();

  const dry = await runCli(['--json', 'release'], { cwd: dir, env });
  assert.equal(dry.exitCode, 2);
  assert.equal(fake.snapshots.length, 0);

  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.commit, commit);
  assert.match(out.snapshot.name, new RegExp(`^cgy dev ${commit.slice(0, 7)} \\d{8}-\\d{4}$`));
  assert.equal(serving(), out.snapshot.id, 'the endpoint serves the snapshot');
  assert.equal(git(dir, 'rev-parse', 'cgy/released/dev').trim(), commit);

  const again = JSON.parse((await runCli(['--json', 'release', '--yes'], { cwd: dir, env })).stdout);
  assert.equal(again.alreadyReleased, true);
  assert.equal(fake.snapshots.length, 1);
});

test('release switches every endpoint of a project with more endpoints than one list page', async () => {
  const dir = await deployed();
  fake.endpoints = [endpoint(), { ...endpoint(), _id: 'e'.repeat(23) + '2', name: 'Second' }, { ...endpoint(), _id: 'e'.repeat(23) + '3', name: 'Third' }];
  fake.maxPageSize = 1;
  try {
    const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    const snapshot = JSON.parse(r.stdout).snapshot.id;
    assert.deepEqual(fake.endpoints.map((e) => e.entrypoint), [snapshot, snapshot, snapshot]);
  } finally {
    fake.maxPageSize = 100;
  }
});

test('rollback switches the endpoints back to the previous release; the project is untouched', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  const r1 = JSON.parse((await runCli(['--json', 'release', '--yes'], { cwd: dir, env })).stdout);
  const second = await deployChange(dir, 'Version two.');
  const r2 = JSON.parse((await runCli(['--json', 'release', '--yes'], { cwd: dir, env })).stdout);
  assert.equal(serving(), r2.snapshot.id);
  const merges = fake.merges.length;

  const rb = await runCli(['--json', 'rollback', '--yes'], { cwd: dir, env });
  assert.equal(rb.exitCode, 0, rb.stdout + rb.stderr);
  const out = JSON.parse(rb.stdout);
  assert.deepEqual([out.from.commit, out.to.commit], [second, first]);
  assert.equal(serving(), r1.snapshot.id);
  assert.equal(git(dir, 'rev-parse', 'cgy/released/dev').trim(), first);
  assert.equal(fake.merges.length, merges, 'nothing imported');
  assert.equal((await runCli(['--json', 'rollback', '--yes'], { cwd: dir, env })).exitCode, 1, 'no release before the first');

  const forward = JSON.parse((await runCli(['--json', 'rollback', '--to', second.slice(0, 8), '--yes'], { cwd: dir, env })).stdout);
  assert.equal(forward.to.commit, second);
  assert.equal(serving(), r2.snapshot.id);
});

test('release refuses when the environment changed since the deploy (exit 3)', async () => {
  const dir = await deployed();
  fake.state = (fake.state ?? []).map((d): NormalizedDoc => (d.type === 'aiAgentV2Skill' ? { ...d, doc: { ...d.doc, instructions: 'Edited in the UI.' } } : d));
  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 3);
  assert.equal(JSON.parse(r.stdout).error.code, 'release.drift');
  assert.equal(fake.snapshots.length, 0);
});

test('release without the deployed tag: the commit recorded in the environment is released', async () => {
  const dir = await deployed();
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  git(dir, 'tag', '-d', 'cgy/deployed/dev');
  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).commit, head);
  assert.match(fake.snapshots[0]?.description ?? '', new RegExp(`^cgy release: env=dev commit=${head}`));
});

test('release after a deploy that did not move the deploy record: the commit the environment is gets released', async () => {
  const dir = await deployed();
  const first = git(dir, 'rev-parse', 'HEAD').trim();
  // The second deploy moves the tag and not the record: a cgy version without the record, or a record that could not be written.
  fake.lexiconWritesFail = true;
  let second: string;
  try {
    second = await deployChange(dir, 'two');
  } finally {
    fake.lexiconWritesFail = false;
  }
  assert.match(fake.lexicons[0]?.description ?? '', new RegExp(`commit=${first}\\.`));

  // Not exit 3 "changed since the deploy of <first>", and not a snapshot of the second commit labelled as the first.
  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).commit, second);
  assert.match(fake.snapshots[0]?.description ?? '', new RegExp(`^cgy release: env=dev commit=${second}`));

  // A later change in Cognigy to another resource is drift against the commit the environment is, not against the record's.
  const tool = fake.state?.find((d) => d.type === 'aiAgentV2Tool');
  assert.ok(tool);
  fake.state?.push({ ...tool, key: 'aiAgentV2Tool:made-in-cognigy', doc: { ...tool.doc, name: 'made_in_cognigy', referenceId: 'made-in-cognigy' } });
  const changed = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(changed.exitCode, 3, changed.stdout);
  assert.match(JSON.parse(changed.stdout).error.message, new RegExp(`^'dev' changed since the deploy of ${second.slice(0, 7)}: tools/made-in-cognigy \\(created\\)`));
  fake.state = fake.state?.filter((d) => d.key !== 'aiAgentV2Tool:made-in-cognigy');

  // The tag counts only while the environment has its changes: the skill changed again in Cognigy, so the record decides.
  fake.state = (fake.state ?? []).map((d): NormalizedDoc => (d.type === 'aiAgentV2Skill' ? { ...d, doc: { ...d.doc, instructions: 'Edited in Cognigy.' } } : d));
  const drifted = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(drifted.exitCode, 3, drifted.stdout);
  assert.equal(JSON.parse(drifted.stdout).error.code, 'release.drift');
});

test('old releases are deleted (keep), the snapshot limit makes room; snapshots in use stay', async () => {
  const dir = await deployed(2);
  fake.snapshots.push({ _id: '9'.repeat(24), name: 'made in the UI', description: 'not a release', createdAt: 1 });
  const names: string[] = [];
  for (const text of ['one', 'two', 'three']) {
    if (names.length > 0) await deployChange(dir, text);
    const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    names.push(JSON.parse(r.stdout).snapshot.name);
  }
  assert.deepEqual(fake.snapshots.map((s) => s.name).sort(), ['made in the UI', names[1], names[2]].sort(), 'keep 2 releases; other snapshots untouched');

  fake.snapshotLimit = 3;
  await deployChange(dir, 'four');
  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.ok(JSON.parse(r.stdout).pruned.includes(names[1]), 'the oldest unused release made room');
});

test('release.endpoints limits which endpoints switch; unknown names fail', async () => {
  const dir = await deployed();
  fake.endpoints.push({ ...endpoint(), _id: 'f'.repeat(24), name: 'Webchat' });
  const f = join(dir, 'cognigy.yaml');
  writeFileSync(f, `${readFileSync(f, 'utf8')}    release:\n      endpoints: [Webchat]\n`);
  const r = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).endpoints, ['Webchat']);
  assert.equal(fake.endpoints[0]?.entrypoint, PROJECT_ID, 'the other endpoint still serves the project');

  writeFileSync(f, readFileSync(f, 'utf8').replace('[Webchat]', '[Nope]'));
  const bad = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(JSON.parse(bad.stdout).error.code, 'release.unknown_endpoint');
});

/** Deployed with a second endpoint, 'Support Test', as the candidate. */
async function deployedWithCandidate(): Promise<string> {
  fake.endpoints.push({ ...endpoint(), _id: 'f'.repeat(24), name: 'Support Test' });
  const dir = await deployed();
  const f = join(dir, 'cognigy.yaml');
  writeFileSync(f, `${readFileSync(f, 'utf8')}    release:\n      candidate: [Support Test]\n`);
  return dir;
}
const on = (name: string) => fake.endpoints.find((e) => e.name === name) as Record<string, unknown>;

test('with release.candidate, release stages on the candidate; --promote switches the customers', async () => {
  const dir = await deployedWithCandidate();
  const first = git(dir, 'rev-parse', 'HEAD').trim();

  const staged = await runCli(['--json', 'release', '--yes'], { cwd: dir, env });
  assert.equal(staged.exitCode, 0, staged.stdout + staged.stderr);
  const s1 = JSON.parse(staged.stdout);
  assert.equal(s1.stage, 'candidate');
  assert.deepEqual(s1.endpoints, ['Support Test']);
  assert.equal(on('Support Test').entrypoint, s1.snapshot.id);
  assert.equal(on('Support Test').overrideSnapshotConnections, true, 'the project’s connections, not the snapshot’s');
  assert.equal(on('Support REST').entrypoint, PROJECT_ID, 'customers still on the project');
  assert.throws(() => git(dir, 'rev-parse', '--verify', '-q', 'cgy/released/dev'), 'not released yet');
  const st = JSON.parse((await runCli(['--json', 'status'], { cwd: dir, env })).stdout);
  assert.deepEqual(st.release, { customers: { kind: 'project' }, candidate: { kind: 'release', name: s1.snapshot.name, commit: first } });
  assert.match((await runCli(['status'], { cwd: dir, env })).stdout, new RegExp(`^Candidate {4}${first.slice(0, 7)} \\(${s1.snapshot.name}\\)$`, 'm'));

  assert.equal((await runCli(['--json', 'release', '--promote'], { cwd: dir, env })).exitCode, 2, 'needs --yes');
  const wrong = await runCli(['--json', 'release', '--promote', '--commit', 'abcdef0', '--yes'], { cwd: dir, env });
  assert.equal(JSON.parse(wrong.stdout).error.code, 'release.candidate_changed');
  const p = await runCli(['--json', 'release', '--promote', '--commit', first.slice(0, 7), '--yes'], { cwd: dir, env });
  assert.equal(p.exitCode, 0, p.stdout + p.stderr);
  assert.deepEqual(JSON.parse(p.stdout).endpoints, ['Support REST']);
  assert.equal(on('Support REST').entrypoint, s1.snapshot.id);
  assert.equal(on('Support REST').overrideSnapshotConnections, true);
  assert.equal(git(dir, 'rev-parse', 'cgy/released/dev').trim(), first);
  assert.equal(JSON.parse((await runCli(['--json', 'release', '--promote', '--yes'], { cwd: dir, env })).stdout).alreadyReleased, true);

  // A second commit staged, then a third before promoting: the second is deleted (customers never had it).
  await deployChange(dir, 'Two.');
  const s2 = JSON.parse((await runCli(['--json', 'release', '--yes'], { cwd: dir, env })).stdout);
  await deployChange(dir, 'Three.');
  const s3 = JSON.parse((await runCli(['--json', 'release', '--yes'], { cwd: dir, env })).stdout);
  assert.equal(s3.discarded, s2.snapshot.name);
  assert.ok(!fake.snapshots.some((x) => x._id === s2.snapshot.id));
  assert.equal(on('Support REST').entrypoint, s1.snapshot.id, 'customers untouched while staging');

  assert.equal((await runCli(['--json', 'release', '--promote', '--yes'], { cwd: dir, env })).exitCode, 0);
  const back = JSON.parse((await runCli(['--json', 'rollback', '--yes'], { cwd: dir, env })).stdout);
  assert.equal(back.to.commit, first, 'rollback skips the discarded candidate');
  assert.deepEqual(back.endpoints, ['Support REST'], 'rollback moves the customer endpoints only');
  assert.equal(on('Support Test').entrypoint, s3.snapshot.id);
});

test('--promote needs candidate endpoints and a staged release', async () => {
  const plain = await deployed();
  assert.equal(JSON.parse((await runCli(['--json', 'release', '--promote', '--yes'], { cwd: plain, env })).stdout).error.code, 'release.no_candidate');
  const dir = await deployedWithCandidate();
  assert.equal(JSON.parse((await runCli(['--json', 'release', '--promote', '--yes'], { cwd: dir, env })).stdout).error.code, 'release.nothing_staged');
  assert.equal((await runCli(['--json', 'release', '--commit', 'abc', '--yes'], { cwd: dir, env })).exitCode, 2, '--commit only with --promote');
});

// --- release --from: a release moved from another environment's project -----------------

test('releasesOf: releases moved here from another environment count; movedFrom leaves out environments on the same project', () => {
  const all = [snap('a', 'prod', C1, 10), snap('m', 'staging', C2, 20), snap('d', 'dev', C2, 30)];
  assert.deepEqual(releasesOf(all, 'prod', ['staging']).map((r) => [r._id, r.environment]), [['a', 'prod'], ['m', 'staging']]);
  const envs = { dev: { baseUrl: 'u', projectRef: 'p1' }, staging: { baseUrl: 'u', projectRef: 'p2' }, prod: { baseUrl: 'u', projectRef: 'p3' }, demo: { baseUrl: 'u', projectRef: 'p3' } };
  assert.deepEqual(movedFrom(envs, 'prod'), ['dev', 'staging'], 'demo shares prod’s project: its snapshots are its own');
});

test('missingConnections and overrideDifferences', () => {
  assert.deepEqual(missingConnections([{ name: 'A', referenceId: 'a' }, { name: 'B', referenceId: 'b' }], [{ referenceId: 'a' }]), [{ name: 'B', referenceId: 'b' }]);
  const overrides = {
    staging: { 'llms/x/llm.yaml': { model: 'small' }, 'endpoints/web/endpoint.yaml': { name: 'S' } },
    prod: { 'llms/x/llm.yaml': { model: 'large' }, 'skills/a/skill.yaml': { description: 'P' }, 'endpoints/web/endpoint.yaml': { name: 'P' } },
  };
  assert.deepEqual(overrideDifferences(overrides, 'staging', 'prod'), ['llms/x/llm.yaml', 'skills/a/skill.yaml'], 'endpoints are not in snapshots');
  assert.deepEqual(overrideDifferences({ staging: { f: { a: 1 } }, prod: { f: { a: 1 } } }, 'staging', 'prod'), []);
});

const prodFake = new FakeCognigy();
before(() => prodFake.start());
after(() => prodFake.stop());
const twoEnv = { ...env, CGY_PROD_API_KEY: KEY };

/** dev (the fake) released from a commit; prod (prodFake) a second project with the same files. */
async function releasedInDev(extra = ''): Promise<string> {
  prodFake.state = normalizePackage(samplePackage());
  prodFake.lexicons = [];
  prodFake.endpoints = [endpoint()];
  prodFake.snapshots = [];
  prodFake.snapshotUploads = 0;
  const dir = await deployed();
  const f = join(dir, 'cognigy.yaml');
  writeFileSync(f, `${readFileSync(f, 'utf8')}  prod:\n    baseUrl: ${prodFake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_PROD_API_KEY}\n${extra}`);
  git(dir, 'commit', '-qam', 'prod');
  for (const args of [['apply', '--env', 'dev', '--yes'], ['release', '--env', 'dev', '--yes']]) {
    const r = await runCli(['--json', ...args], { cwd: dir, env: twoEnv });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  }
  return dir;
}

test('release --from moves the release dev’s customers have to prod', async () => {
  const dir = await releasedInDev();
  const commit = git(dir, 'rev-parse', 'HEAD').trim();
  const devRelease = fake.snapshots[0];
  assert.equal((await runCli(['--json', 'apply', '--env', 'prod', '--yes'], { cwd: dir, env: twoEnv })).exitCode, 0);

  assert.equal((await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev'], { cwd: dir, env: twoEnv })).exitCode, 2, 'needs --yes');
  assert.equal(prodFake.snapshotUploads, 0);
  const r = await runCli(['release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`Released ${commit.slice(0, 7)} from 'dev' to 'Acme' \\(prod\\)`));
  assert.doesNotMatch(r.stderr, /warning/i, 'prod is the commit and has its connections');
  assert.equal(prodFake.snapshotUploads, 1);
  const moved = prodFake.snapshots[0];
  assert.equal(moved?.name, devRelease?.name, 'the snapshot keeps its name');
  assert.equal(prodFake.endpoints[0]?.entrypoint, moved?._id);
  assert.equal(prodFake.endpoints[0]?.overrideSnapshotConnections, true, 'prod’s own connections');
  assert.equal(git(dir, 'rev-parse', 'cgy/released/prod').trim(), commit);

  const again = JSON.parse((await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv })).stdout);
  assert.equal(again.alreadyReleased, true);
  assert.equal(JSON.parse((await runCli(['--json', 'release', '--env', 'prod', '--yes'], { cwd: dir, env: twoEnv })).stdout).alreadyReleased, true, 'a release of prod’s own');
  const st = JSON.parse((await runCli(['--json', 'status', '--env', 'prod'], { cwd: dir, env: twoEnv })).stdout);
  assert.deepEqual(st.release.customers, { kind: 'release', name: moved?.name, commit });
});

test('release --from goes on when the deploy record of the target cannot be read: it is only used for a warning', async () => {
  const dir = await releasedInDev();
  assert.equal((await runCli(['--json', 'apply', '--env', 'prod', '--yes'], { cwd: dir, env: twoEnv })).exitCode, 0);
  prodFake.lexiconReadStatus = 500;
  try {
    const r = await runCli(['release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /deploy record of 'prod' could not be read/);
    assert.equal(prodFake.snapshotUploads, 1);
  } finally {
    prodFake.lexiconReadStatus = undefined;
  }
});

test('release --from refuses when prod lacks a connection the release uses; warns about overrides and the project', async () => {
  const dir = await releasedInDev('overrides:\n  prod:\n    llms/gpt-4o-mini/llm.yaml:\n      name: Large\n');
  prodFake.state = (prodFake.state ?? []).filter((d) => d.type !== 'connection');
  const r = await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv });
  assert.equal(r.exitCode, 1, r.stdout + r.stderr);
  const error = JSON.parse(r.stdout).error;
  assert.equal(error.code, 'release.missing_connections');
  assert.deepEqual(error.details.missing.map((m: { referenceId: string }) => m.referenceId), ['conn-ref']);
  assert.equal(prodFake.snapshotUploads, 0);

  const forced = await runCli(['release', '--env', 'prod', '--from', 'dev', '--yes', '--force'], { cwd: dir, env: twoEnv });
  assert.equal(forced.exitCode, 0, forced.stdout + forced.stderr);
  assert.match(forced.stderr, /values of 'dev' for what cognigy\.yaml overrides differently in 'prod': llms\/gpt-4o-mini\/llm\.yaml/);
  assert.match(forced.stderr, /is not a deployed commit, not [0-9a-f]{7}/);
});

test('release --from needs a release in the source; not with --promote or itself', async () => {
  const dir = await releasedInDev();
  fake.endpoints[0] = { ...fake.endpoints[0], entrypoint: PROJECT_ID };
  assert.equal(JSON.parse((await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv })).stdout).error.code, 'release.from_nothing');
  assert.equal((await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev', '--promote', '--yes'], { cwd: dir, env: twoEnv })).exitCode, 2);
  assert.equal((await runCli(['--json', 'release', '--env', 'prod', '--from', 'prod', '--yes'], { cwd: dir, env: twoEnv })).exitCode, 2);
});

test('release --from refuses when the release’s knowledge stores have another referenceId in the target', async () => {
  fake.state = (fake.state ?? []).map((d): NormalizedDoc => (d.type === 'aiAgentV2' ? { ...d, doc: { ...d.doc, knowledge: { ragMode: 'agent', ragType: 'cognigy', cognigyParameters: { stores: ['store-dev'], topK: 5 } } } } : d));
  fake.knowledgeStores = [{ _id: '3'.repeat(24), name: 'FAQ', referenceId: 'store-dev' }];
  try {
    const dir = await releasedInDev();
    prodFake.knowledgeStores = [{ _id: '4'.repeat(24), name: 'FAQ', referenceId: 'store-prod' }];
    const r = await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv });
    assert.equal(r.exitCode, 1, r.stdout + r.stderr);
    const error = JSON.parse(r.stdout).error;
    assert.equal(error.code, 'release.knowledge_stores');
    assert.deepEqual(error.details.stores, ['FAQ']);
    assert.equal(prodFake.snapshotUploads, 0);

    // Copied with cgy knowledge copy: the same referenceId, so the moved release finds it.
    prodFake.knowledgeStores = [{ _id: '4'.repeat(24), name: 'FAQ', referenceId: 'store-dev' }];
    const ok = await runCli(['--json', 'release', '--env', 'prod', '--from', 'dev', '--yes'], { cwd: dir, env: twoEnv });
    assert.equal(ok.exitCode, 0, ok.stdout + ok.stderr);
  } finally {
    fake.knowledgeStores = [];
    prodFake.knowledgeStores = [];
  }
});
