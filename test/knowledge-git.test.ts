import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { parse } from 'yaml';
import { canonicalCtxt, inexactChunk, parseCtxt, renderCtxt } from '../src/project/ctxt.js';
import { parseConfig } from '../src/project/config.js';
import { managedStores, storeChanges } from '../src/project/knowledge.js';
import { normalizePackage, type NormalizedDoc } from '../src/project/normalize.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

// Knowledge stores managed in git as CTXT files (SPEC.md §13 Q7, knowledge.stores).

test('renderCtxt: canonical form; parseCtxt reads it back; canonicalCtxt is stable', () => {
  const text = renderCtxt({ tags: ['faq', 'returns'], chunks: [{ text: 'Refunds take 5 days.  ', data: { url: 'https://x', rank: 3 } }, { text: 'Line one\nline two' }] });
  assert.equal(text, '`version: 1`\n`tags: [faq, returns]`\n\nRefunds take 5 days.\n`rank: 3`\n`url: https://x`\n\nLine one\nline two\n');
  assert.deepEqual(parseCtxt(text), { tags: ['faq', 'returns'], chunks: [{ text: 'Refunds take 5 days.', data: { rank: '3', url: 'https://x' } }, { text: 'Line one\nline two' }] });
  assert.equal(canonicalCtxt(text), text);
  // Hand-written: no header, Windows line breaks, extra blank lines, unsorted metadata.
  const hand = 'First chunk.\r\n`b: 2`\r\n`a: 1`\r\n\r\n\r\nSecond chunk.   \r\n';
  assert.equal(canonicalCtxt(hand), '`version: 1`\n\nFirst chunk.\n`a: 1`\n`b: 2`\n\nSecond chunk.\n');
  assert.equal(canonicalCtxt(canonicalCtxt(hand)), canonicalCtxt(hand));
});

test('inexactChunk: what CTXT cannot hold as it is', () => {
  assert.equal(inexactChunk({ text: 'Fine.\nTwo lines.' }), undefined);
  assert.match(inexactChunk({ text: 'One.\n\nTwo.' }) ?? '', /blank line/);
  assert.match(inexactChunk({ text: 'Text\n`key: value`' }) ?? '', /metadata/);
  assert.match(inexactChunk({ text: 'x', disabled: true }) ?? '', /disabled/);
});

test('knowledge.stores in cognigy.yaml: names or all; none by default', () => {
  const base = 'version: 1\nproject: p\nenvironments:\n  dev:\n    baseUrl: https://x\n    projectRef: p\n    apiKey: ${env:K}\n';
  assert.deepEqual(parseConfig(base, 'c').knowledge, { stores: [] });
  assert.deepEqual(parseConfig(`${base}knowledge:\n  stores: [FAQ, FAQ, Policies]\n`, 'c').knowledge, { stores: ['FAQ', 'Policies'] });
  assert.deepEqual(parseConfig(`${base}knowledge:\n  stores: all\n`, 'c').knowledge, { stores: 'all' });
  assert.throws(() => parseConfig(`${base}knowledge:\n  stores: 3\n  other: 1\n`, 'c'), /knowledge\.other: unknown key[\s\S]*knowledge\.stores: must be a list of store names, or 'all'/);
  const stores = [{ _id: '1', name: 'FAQ', referenceId: 'a' }, { _id: '2', name: 'Web', referenceId: 'b' }];
  assert.deepEqual(managedStores(stores, { stores: ['FAQ', 'Gone'] }), { managed: [stores[0]], missing: ['Gone'] });
});

test('storeChanges: create, settings, changed and removed sources', () => {
  const ctxt = (t: string) => renderCtxt({ chunks: [{ text: t }] });
  const actual = { name: 'FAQ', description: 'old', sources: [{ name: 'A', content: ctxt('a') }, { name: 'B', content: ctxt('b') }, { name: 'C', content: ctxt('c') }] };
  const desired = { name: 'FAQ', description: 'new', sources: [{ name: 'A', content: 'a\n' }, { name: 'B', content: ctxt('b2') }, { name: 'D', content: ctxt('d') }] };
  const c = storeChanges(desired, actual);
  assert.equal(c.create, false);
  assert.deepEqual(c.settings, { description: 'new' });
  assert.deepEqual(c.upload.map((u) => u.name), ['B', 'D'], "A only differs in form: not a change");
  assert.deepEqual(c.remove, ['C']);
  assert.equal(storeChanges(desired, undefined).create, true);
});

// --- through the CLI, against the fake API -------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
const env = { CGY_DEV_API_KEY: KEY };
const FAQ = '1'.repeat(24);

beforeEach(() => {
  fake.lexicons = [];
  fake.state = normalizePackage(samplePackage()).map((d): NormalizedDoc =>
    d.type === 'aiAgentV2' ? { ...d, doc: { ...d.doc, knowledge: { ragMode: 'agent', ragType: 'cognigy', cognigyParameters: { stores: ['store-faq'], topK: 5 } } } } : d,
  );
  fake.merges = [];
  fake.knowledgeUploads = [];
  fake.knowledgeUploadsFail = false;
  fake.knowledgeStores = [
    { _id: FAQ, name: 'FAQ', referenceId: 'store-faq', description: 'Questions customers ask', language: 'en-US' },
    { _id: '2'.repeat(24), name: 'Website', referenceId: 'store-web' },
  ];
  fake.knowledgeSources = {
    [FAQ]: [
      { _id: 'a'.repeat(24), name: 'Returns', type: 'manual', status: 'ready', description: 'Return policy', metaData: { tags: ['returns'] }, chunks: [{ order: 0, text: 'Refunds take 5 days.', data: { url: 'https://acme.com/returns', rank: 3 } }, { order: 1, text: 'Paragraph one.\n\nParagraph two.' }] },
      { _id: 'b'.repeat(24), name: 'Shipping', type: 'url', status: 'ready', chunks: [{ order: 0, text: 'We ship worldwide.' }] },
    ],
  };
});

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}

async function pulled(): Promise<{ dir: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-kgit-'));
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\nknowledge:\n  stores: [FAQ]\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.com');
  const r = await runCli(['pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Not managed yet: .*knowledgeStore \(1\)/m, `Website only, FAQ is managed: ${r.stdout}`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'pulled');
  return { dir, stderr: r.stderr };
}

test('pull writes managed stores as CTXT files; plan then shows nothing', async () => {
  const { dir, stderr } = await pulled();
  const store = parse(readFileSync(join(dir, 'knowledge-stores/faq/store.yaml'), 'utf8'));
  assert.deepEqual(store, {
    $kind: 'knowledgeStore',
    name: 'FAQ',
    description: 'Questions customers ask',
    language: 'en-US',
    sources: [
      { name: 'Returns', description: 'Return policy', content: { $file: 'returns.ctxt' } },
      { name: 'Shipping', content: { $file: 'shipping.ctxt' } },
    ],
  });
  assert.equal(readFileSync(join(dir, 'knowledge-stores/faq/returns.ctxt'), 'utf8'), '`version: 1`\n`tags: [returns]`\n\nRefunds take 5 days.\n`rank: 3`\n`url: https://acme.com/returns`\n\nParagraph one.\n\nParagraph two.\n');
  assert.ok(!existsSync(join(dir, 'knowledge-stores/website')), 'only the stores cognigy.yaml lists');
  assert.match(stderr, /1 knowledge chunk cannot be kept exactly as CTXT[\s\S]*FAQ \/ Returns, chunk 2: has a blank line/);
  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stdout);
});

test('an apply that stops in a knowledge store reports the steps done before it stopped', async () => {
  const { dir } = await pulled();
  writeFileSync(join(dir, 'knowledge-stores/faq/returns.ctxt'), `${readFileSync(join(dir, 'knowledge-stores/faq/returns.ctxt'), 'utf8')}\nExchanges are free.\n`);
  const storeFile = join(dir, 'knowledge-stores/faq/store.yaml');
  writeFileSync(storeFile, readFileSync(storeFile, 'utf8').replace(/ {2}- content:\n {6}\$file: shipping.ctxt\n {4}name: Shipping\n/, ''));
  execFileSync('git', ['rm', '-q', 'knowledge-stores/faq/shipping.ctxt'], { cwd: dir });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'knowledge');

  fake.knowledgeUploadsFail = true;
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.error, r.stdout);
  // Shipping was removed; Returns was deleted for its upload, which failed: it is gone, and the result says so.
  assert.deepEqual(out.result.knowledge, [{ store: 'FAQ', created: false, uploaded: [], removed: ['Shipping'], awaitingUpload: ['Returns'] }]);
  assert.deepEqual(out.result.deployRecord, { skipped: 'the apply stopped before it was recorded' });
});

test('apply uploads changed sources, removes deleted ones, creates new stores before the agents that use them', async () => {
  const { dir } = await pulled();
  // The Returns source gains a chunk; Shipping is removed; a new store 'Policies' that the agent searches too.
  writeFileSync(join(dir, 'knowledge-stores/faq/returns.ctxt'), `${readFileSync(join(dir, 'knowledge-stores/faq/returns.ctxt'), 'utf8')}\nExchanges are free.\n`);
  const storeFile = join(dir, 'knowledge-stores/faq/store.yaml');
  writeFileSync(storeFile, readFileSync(storeFile, 'utf8').replace(/ {2}- content:\n {6}\$file: shipping.ctxt\n {4}name: Shipping\n/, ''));
  execFileSync('git', ['rm', '-q', 'knowledge-stores/faq/shipping.ctxt'], { cwd: dir });
  mkdirSync(join(dir, 'knowledge-stores/policies'));
  writeFileSync(join(dir, 'knowledge-stores/policies/store.yaml'), '$kind: knowledgeStore\nname: Policies\nsources:\n  - name: Privacy\n    content:\n      $file: privacy.ctxt\n');
  writeFileSync(join(dir, 'knowledge-stores/policies/privacy.ctxt'), 'We never sell your data.\n');
  const agent = join(dir, 'agents/acme-support/agent.yaml');
  writeFileSync(agent, readFileSync(agent, 'utf8').replace('- knowledgeStore:FAQ', '- knowledgeStore:FAQ\n      - knowledgeStore:Policies'));
  writeFileSync(join(dir, 'cognigy.yaml'), readFileSync(join(dir, 'cognigy.yaml'), 'utf8').replace('[FAQ]', '[FAQ, Policies]'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'knowledge');

  const planRun = await runCli(['--json', 'plan'], { cwd: dir, env });
  const plan = JSON.parse(planRun.stdout);
  assert.ok(plan.creates, planRun.stdout + planRun.stderr);
  assert.deepEqual(plan.creates.map((c: { resource: string }) => c.resource), ['knowledge-stores/policies']);
  assert.deepEqual(plan.updates.map((c: { resource: string }) => c.resource).sort(), ['agents/acme-support', 'knowledge-stores/faq']);

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.knowledge, [
    { store: 'FAQ', created: false, uploaded: ['Returns'], removed: ['Shipping'] },
    { store: 'Policies', created: true, uploaded: ['Privacy'], removed: [] },
  ]);
  const policies = fake.knowledgeStores.find((s) => s.name === 'Policies');
  const agentDoc = fake.state?.find((d) => d.type === 'aiAgentV2');
  assert.deepEqual((agentDoc?.doc.knowledge as { cognigyParameters: { stores: string[] } }).cognigyParameters.stores, ['store-faq', policies?.referenceId], 'the agent got the new store’s referenceId');
  assert.deepEqual(fake.knowledgeSources[FAQ]?.map((s) => [s.name, s.chunks.length]), [['Returns', 4]], 'uploaded again: the blank line split a chunk, plus the new one');
  assert.deepEqual(out.remaining, { creates: [], updates: [], renames: [], deletes: [], unchanged: out.remaining.unchanged }, 'verified: nothing left');

  // Removing the store's folder deletes it.
  execFileSync('git', ['rm', '-rq', 'knowledge-stores/policies'], { cwd: dir });
  writeFileSync(agent, readFileSync(agent, 'utf8').replace('\n      - knowledgeStore:Policies', ''));
  git(dir, 'commit', '-qam', 'no policies');
  const del = JSON.parse((await runCli(['--json', 'apply', '--yes'], { cwd: dir, env })).stdout);
  assert.ok(del.deleted.includes('knowledge-stores/policies'), JSON.stringify(del));
  assert.ok(!fake.knowledgeStores.some((s) => s.name === 'Policies'));
});
