import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { parse } from 'yaml';
import { resolveStores, storeKeys, storeReferences } from '../src/project/knowledge.js';
import { normalizePackage, type NormalizedDoc } from '../src/project/normalize.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

// Knowledge stores are referred to by name (SPEC.md §13 Q7): each environment
// has its own store referenceIds.

const store = (name: string, referenceId: string) => ({ _id: `${referenceId}-db`.padEnd(24, '0').slice(0, 24), name, referenceId });

test('storeKeys: referenceId -> knowledgeStore:<name>; names used twice keep their referenceId', () => {
  const { keys, ambiguous } = storeKeys([store('FAQ', 'r1'), store('Docs', 'r2'), store('Docs', 'r3')]);
  assert.deepEqual([...keys], [['r1', 'knowledgeStore:FAQ']]);
  assert.deepEqual(ambiguous, ['Docs']);
});

test('resolveStores: names -> this environment’s referenceIds; missing or ambiguous names change nothing', () => {
  const docs = [{ key: 'aiAgentV2:a', doc: { knowledge: { cognigyParameters: { stores: ['knowledgeStore:FAQ'] } }, name: 'Uses knowledgeStore:FAQ' } }];
  const [resolved] = resolveStores(docs, [store('FAQ', 'staging-ref')], 'staging');
  assert.deepEqual(resolved?.doc, { knowledge: { cognigyParameters: { stores: ['staging-ref'] } }, name: 'Uses knowledgeStore:FAQ' }, 'only values that start with the prefix are references');
  assert.deepEqual([...storeReferences(docs)], [['FAQ', ['aiAgentV2:a']]]);

  assert.throws(() => resolveStores(docs, [], 'staging'), (e: Error & { code?: string }) => e.code === 'apply.knowledge_store' && /'FAQ' does not exist in 'staging' \(used by aiAgentV2:a\)/.test(e.message));
  assert.throws(() => resolveStores(docs, [store('FAQ', 'x'), store('FAQ', 'y')], 'staging'), /'FAQ' exists more than once in 'staging'/);
});

// --- through the CLI, against the fake API -------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
const env = { CGY_DEV_API_KEY: KEY };

/** The fake as an environment whose agent searches the store `storeRef` (named 'Returns FAQ'). */
function environmentWithStore(storeRef: string, stores = [store('Returns FAQ', storeRef)]): void {
  fake.state = normalizePackage(samplePackage()).map((d): NormalizedDoc =>
    d.type === 'aiAgentV2' ? { ...d, doc: { ...d.doc, knowledge: { ragMode: 'agent', ragType: 'cognigy', cognigyParameters: { stores: [storeRef], topK: 5 } } } } : d,
  );
  fake.knowledgeStores = stores;
  fake.merges = [];
  fake.lexicons = [];
}
beforeEach(() => environmentWithStore('store-dev'));

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}

async function pulled(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-knowledge-'));
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.com');
  const r = await runCli(['pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'pulled');
  return dir;
}
const agentFile = (dir: string) => join(dir, 'agents/acme-support/agent.yaml');

test('pull writes knowledge stores by name; plan then shows nothing', async () => {
  const dir = await pulled();
  const agent = parse(readFileSync(agentFile(dir), 'utf8'));
  assert.deepEqual(agent.knowledge.cognigyParameters.stores, ['knowledgeStore:Returns FAQ']);
  assert.ok(!readFileSync(agentFile(dir), 'utf8').includes('store-dev'));
  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stdout);
});

test('apply to another environment uses that environment’s store with the same name', async () => {
  const dir = await pulled();
  // "staging": same store name, its own referenceId.
  environmentWithStore('store-staging');
  const f = agentFile(dir);
  writeFileSync(f, readFileSync(f, 'utf8').replace('topK: 5', 'topK: 8'));
  git(dir, 'commit', '-qam', 'more results');

  const plan = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout);
  assert.deepEqual(plan.updates.map((u: { resource: string }) => u.resource), ['agents/acme-support'], 'only the real change, not the store id');

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const agent = fake.state?.find((d) => d.type === 'aiAgentV2');
  assert.deepEqual((agent?.doc.knowledge as { cognigyParameters: unknown }).cognigyParameters, { stores: ['store-staging'], topK: 8 });
  assert.deepEqual(JSON.parse(r.stdout).remaining.updates, []);
});

test('apply stops before any change when the environment has no store with that name', async () => {
  const dir = await pulled();
  environmentWithStore('store-dev', [store('Something else', 'x')]);
  const f = agentFile(dir);
  writeFileSync(f, readFileSync(f, 'utf8').replace('topK: 5', 'topK: 8'));
  git(dir, 'commit', '-qam', 'more results');

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  const error = JSON.parse(r.stdout).error;
  assert.equal(error.code, 'apply.knowledge_store');
  assert.deepEqual(error.details.missing, ['Returns FAQ']);
  assert.match(error.hint, /cgy knowledge copy/);
  assert.equal(fake.merges.length, 0, 'nothing imported');
});

test('pull warns about store names used twice and keeps the referenceId', async () => {
  environmentWithStore('store-dev', [store('Returns FAQ', 'store-dev'), store('Returns FAQ', 'store-other')]);
  const dir = mkdtempSync(join(tmpdir(), 'cgy-knowledge-'));
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  const r = await runCli(['pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stderr, /knowledge store name 'Returns FAQ' is used more than once/);
  assert.deepEqual(parse(readFileSync(agentFile(dir), 'utf8')).knowledge.cognigyParameters.stores, ['store-dev']);
});
