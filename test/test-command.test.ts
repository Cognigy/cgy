import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { MANAGED_ROOTS, renderFiles } from '../src/project/files.js';
import { junitXml } from '../src/project/junit.js';
import { normalizePackage } from '../src/project/normalize.js';
import { parseScenario, simulatorName, type Scenario } from '../src/project/scenarios.js';
import { writeFileSet } from '../src/project/writer.js';
import type { Issue } from '../src/project/config.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

const GREETING = [
  '$kind: scenario',
  'name: Greeting',
  'persona:',
  '  name: Sam',
  '  description: A polite customer who writes short messages.',
  'mission: Say hello and ask what the assistant can help with.',
  'maxTurns: 4',
  'criteria:',
  '  - name: Offers help',
  '    text: The agent greets the customer and offers to help.',
  '',
].join('\n');

test('parseScenario: defaults, and every problem at once', () => {
  const issues: Issue[] = [];
  const ok = parseScenario({ $kind: 'scenario', name: 'Greeting', persona: { name: 'Sam', description: 'd' }, mission: 'm', criteria: [{ name: 'n', text: 't' }] }, 'p.yaml', issues);
  assert.deepEqual(issues, []);
  assert.deepEqual([ok?.maxTurns, ok?.runs, ok?.pass], [6, 2, 1]);

  const bad: Issue[] = [];
  assert.equal(parseScenario({ $kind: 'x', name: 'a/b', persona: {}, runs: 0, pass: 2, criteria: [], extra: 1 }, 'p.yaml', bad), undefined);
  assert.deepEqual(
    bad.map((i) => i.message.split(' ')[0]),
    ['unknown', '$kind', 'name', 'persona', 'mission', 'runs', 'pass', 'criteria:'],
  );
});

test('simulatorName: allowed characters, and a new name when the definition changes', () => {
  const s: Scenario = { path: 'p', name: 'Greeting', persona: { name: 'Sam', description: 'd' }, mission: 'm', maxTurns: 6, runs: 2, pass: 1, criteria: [{ name: 'n', text: 't' }] };
  assert.match(simulatorName(s), /^cgy Greeting \([0-9a-f]{8}\)$/);
  assert.equal(simulatorName({ ...s, runs: 5, pass: 0.5 }), simulatorName(s), 'runs and pass are not part of the scenario');
  assert.notEqual(simulatorName({ ...s, mission: 'other' }), simulatorName(s));
});

test('junitXml: one suite per scenario, failures escaped', () => {
  const xml = junitXml('cgy test dev', [
    { suite: 'Greeting', name: 'Greeting #1' },
    { suite: 'Greeting', name: 'Greeting #2', failure: 'Offers help: said "no" & <left>' },
  ]);
  assert.match(xml, /<testsuites name="cgy test dev" tests="2" failures="1">/);
  assert.match(xml, /<failure message="Offers help: said &quot;no&quot; &amp; &lt;left&gt;">/);
});

// --- through the CLI, against the fake API -------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.scenarios = [];
  fake.batches = [];
  fake.simulatorOutcomes = {};
});
const env = { CGY_DEV_API_KEY: KEY };

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-test-'));
  writeFileSet(dir, renderFiles(normalizePackage(samplePackage())), MANAGED_ROOTS);
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  mkdirSync(join(dir, 'tests/scenarios'), { recursive: true });
  writeFileSync(join(dir, 'tests/scenarios/greeting.yaml'), GREETING);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

test('cgy test runs each scenario against the agent and passes', async () => {
  const dir = project();
  const r = await runCli(['--json', 'test'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.passed, true);
  assert.deepEqual(out.scenarios.map((s: { name: string; succeeded: number; required: number }) => [s.name, s.succeeded, s.required]), [['Greeting', 2, 2]]);

  assert.equal(fake.scenarios.length, 1);
  assert.match(fake.scenarios[0]?.name ?? '', /^cgy Greeting \([0-9a-f]{8}\)$/);
  assert.deepEqual(fake.scenarios[0]?.definition.successCriteria, [{ type: 'text', params: { name: 'Offers help', text: 'The agent greets the customer and offers to help.' } }]);
  const body = fake.batches[0]?.body as { numberOfExecutions: number; runConfig: Record<string, unknown>; projectReference: string };
  assert.equal(body.numberOfExecutions, 2);
  assert.equal(body.projectReference, PROJECT_ID);
  assert.deepEqual(body.runConfig, { targetType: 'agent', agentReferenceId: 'agent-ref', entrypoint: PROJECT_ID, largeLanguageModelReferenceId: 'llm-ref', localeReferenceId: 'locale-ref-en' });

  // Again: the same scenario is reused.
  assert.equal((await runCli(['test'], { cwd: dir, env })).exitCode, 0);
  assert.equal(fake.scenarios.length, 1);
});

test('a changed scenario is a new one in the Simulator; the old version is deleted', async () => {
  const dir = project();
  await runCli(['test'], { cwd: dir, env });
  const first = fake.scenarios[0]?.name;
  const f = join(dir, 'tests/scenarios/greeting.yaml');
  writeFileSync(f, readFileSync(f, 'utf8').replace('Say hello', 'Say hi'));
  assert.equal((await runCli(['test'], { cwd: dir, env })).exitCode, 0);
  assert.equal(fake.scenarios.length, 1);
  assert.notEqual(fake.scenarios[0]?.name, first);
});

test('failing runs: exit 5, reasons in the output and the JUnit file', async () => {
  const dir = project();
  fake.simulatorOutcomes = { 'cgy Greeting ': [true, false] };
  const r = await runCli(['test', '--junit', 'results.xml'], { cwd: dir, env });
  assert.equal(r.exitCode, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /Greeting: 1\/2 runs succeeded, 2 needed/);
  assert.match(r.stdout, /run 2, Offers help: It did not\./);
  const xml = readFileSync(join(dir, 'results.xml'), 'utf8');
  assert.match(xml, /tests="2" failures="1"/);
  assert.match(xml, /Offers help: It did not\./);

  const f = join(dir, 'tests/scenarios/greeting.yaml');
  writeFileSync(f, `${readFileSync(f, 'utf8')}pass: 0.5\n`);
  assert.equal((await runCli(['test'], { cwd: dir, env })).exitCode, 0, 'pass: 0.5 needs 1 of 2');
});

test('invalid scenarios fail before any API call, also in validate; --scenario picks', async () => {
  const dir = project();
  writeFileSync(join(dir, 'tests/scenarios/bad.yaml'), '$kind: scenario\nname: Bad\nagent: nobody\n');
  const r = await runCli(['--json', 'test'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.stdout).error.code, 'test.invalid');
  assert.equal(fake.scenarios.length, 0);
  const v = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(v.exitCode, 1);
  assert.ok(JSON.parse(v.stdout).error.details.issues.some((i: { path: string }) => i.path === 'tests/scenarios/bad.yaml'));

  writeFileSync(join(dir, 'tests/scenarios/bad.yaml'), GREETING.replace('name: Greeting', 'name: Other'));
  const one = await runCli(['--json', 'test', '--scenario', 'Other'], { cwd: dir, env });
  assert.equal(one.exitCode, 0, one.stdout + one.stderr);
  assert.deepEqual(JSON.parse(one.stdout).scenarios.map((s: { name: string }) => s.name), ['Other']);
  assert.equal((await runCli(['test', '--scenario', 'Nope'], { cwd: dir, env })).exitCode, 2);
});

test('--candidate runs against the release the candidate endpoints serve', async () => {
  const dir = project();
  const f = join(dir, 'cognigy.yaml');
  assert.equal(JSON.parse((await runCli(['--json', 'test', '--candidate'], { cwd: dir, env })).stdout).error.code, 'test.no_candidate');
  writeFileSync(f, `${readFileSync(f, 'utf8')}    release:\n      candidate: [Support Test]\n`);
  const ep = (id: string, name: string, entrypoint: string) => ({ _id: id.repeat(24), name, channel: 'rest', URLToken: id, entrypoint, overrideSnapshotConnections: true });
  const snapshot = { _id: '5'.repeat(24), name: 'cgy dev 1111111 20261129-1200', description: `cgy release: env=dev commit=${'1'.repeat(40)} x`, createdAt: 1 };
  fake.snapshots = [snapshot];
  fake.endpoints = [ep('e', 'Support REST', PROJECT_ID), ep('f', 'Support Test', PROJECT_ID)];
  assert.equal(JSON.parse((await runCli(['--json', 'test', '--candidate'], { cwd: dir, env })).stdout).error.code, 'test.nothing_staged');

  (fake.endpoints[1] as Record<string, unknown>).entrypoint = snapshot._id;
  const r = await runCli(['--json', 'test', '--candidate'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).release, { name: snapshot.name, commit: '1'.repeat(40) });
  const body = fake.batches.at(-1)?.body as { name: string; runConfig: Record<string, unknown> };
  assert.equal(body.runConfig.entrypoint, snapshot._id, 'the runs use the candidate snapshot, not the project');
  assert.equal(body.name, 'cgy test dev 1111111 candidate');
  fake.endpoints = [];
  fake.snapshots = [];
});
