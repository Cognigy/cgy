import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { decideActions } from '../src/project/apply.js';
import { MANAGED_ROOTS, renderFiles, serialize } from '../src/project/files.js';
import { docsFromFiles } from '../src/project/loader.js';
import { normalizePackage } from '../src/project/normalize.js';
import { computePlan } from '../src/project/plan.js';
import { writeFileSet } from '../src/project/writer.js';
import { FakeCognigy, KEY, PROJECT_ID, dbId } from './fixtures/fake-cognigy.js';
import { samplePackage, sampleProjectFiles } from './fixtures/package.js';
import { runCli } from './helpers.js';

// --- decision logic (pure) ----------------------------------------------------------

function sampleFiles(): Map<string, string> {
  return new Map([...renderFiles(normalizePackage(samplePackage()))].map(([p, c]) => [p, serialize(c)]));
}

test('decideActions: replace what exists, create what is new, never import existing connections', () => {
  const actual = sampleFiles();
  const desired = new Map(actual);
  desired.set('skills/refunds/instructions.md', 'changed');
  desired.set('connections/open-ai/connection.yaml', (desired.get('connections/open-ai/connection.yaml') as string).replace('name: Open AI', 'name: Open AI renamed'));
  desired.set('personas/new/persona.yaml', '$kind: aiAgentV2Persona\nname: New\nreferenceId: persona-new\n');
  desired.set('connections/crm/connection.yaml', '$kind: connection\nfields:\n  apiKey: ${env:CRM_KEY}\nname: CRM\nreferenceId: conn-crm\n');
  desired.set('project/locales/en-us.yaml', '$kind: locale\nname: en-US\nnluLanguage: de-DE\nprimary: true\n');
  for (const p of [...desired.keys()]) if (p.startsWith('tools/lookup-order/')) desired.delete(p);

  const plan = computePlan(desired, actual);
  const resources = [{ _id: 'tool-db-id', type: 'aiAgentV2Tool', referenceId: 'tool-ref', name: 'lookup_order' }];
  const a = decideActions(plan, docsFromFiles(desired), docsFromFiles(actual), resources);

  assert.deepEqual(a.importDocs.map((d) => d.key).sort(), ['aiAgentV2Persona:persona-new', 'aiAgentV2Skill:skill-ref', 'connection:conn-crm', 'locale:en-US']);
  assert.deepEqual([...a.existingKeys], ['aiAgentV2Skill:skill-ref']);
  assert.deepEqual(a.newConnections.map((c) => c.key), ['connection:conn-crm']);
  assert.deepEqual(a.existingConnections.map((c) => c.key), ['connection:conn-ref']);
  assert.deepEqual(a.deletes, [{ resource: 'tools/lookup-order', type: 'aiAgentV2Tool', id: 'tool-db-id', name: 'lookup_order' }]);
  assert.deepEqual(a.unsupported.map((u) => u.resource), ['connections/open-ai', 'project/locales/en-us']);
  assert.deepEqual(a.compileFlows, []);
  assert.deepEqual(a.newLocales, [], 'an existing locale is not created again');
});

test('decideActions: deletes in a safe order, flows to compile', () => {
  const actual = sampleFiles();
  const desired = new Map(actual);
  for (const p of [...desired.keys()]) if (/^(agents|personas|connections|llms)\//.test(p)) desired.delete(p);
  desired.set('flows/lookup-order/code/find-order-nodecode.ts', 'input.x = 2;');
  const plan = computePlan(desired, actual);
  const keys = ['aiAgentV2:agent-ref', 'aiAgentV2Persona:persona-ref', 'connection:conn-ref', 'largeLanguageModel:llm-ref'];
  const resources = keys.map((k) => ({ _id: dbId(k), type: k.split(':')[0] as string, referenceId: k.split(':')[1] as string }));
  const a = decideActions(plan, docsFromFiles(desired), docsFromFiles(actual), resources);
  assert.deepEqual(a.deletes.map((d) => d.type), ['aiAgentV2', 'aiAgentV2Persona', 'largeLanguageModel', 'connection']);
  assert.deepEqual(a.compileFlows, ['flow-ref']);
});

// --- cgy apply against the stateful fake -------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.merges = [];
  fake.compiled = [];
  fake.credentialPatches = [];
});
const env = { CGY_DEV_API_KEY: KEY };

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' }).toString();
}

function project(protectedEnv = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-apply-'));
  writeFileSet(dir, sampleProjectFiles(), MANAGED_ROOTS);
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n${protectedEnv ? '    protected: true\n' : ''}`,
  );
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function commit(dir: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change');
}

test('apply without --yes shows the plan and changes nothing (exit 2)', async () => {
  const dir = project();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'changed');
  const r = await runCli(['apply'], { cwd: dir, env });
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /~ skills\/refunds/, 'the plan is on stdout');
  assert.match(r.stderr, /Re-run with --yes/);
  assert.equal(fake.merges.length, 0);
});

test('apply: replaces changed resources, creates new ones, deletes removed ones, verifies and tags', async () => {
  const dir = project();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), '1. Ask.\n2. Refund.\n3. Thank.');
  rmSync(join(dir, 'tools', 'lookup-order'), { recursive: true });
  // Removing a tool means removing its uses too (apply checks references).
  for (const f of ['agents/acme-support/agent.yaml', 'skills/refunds/skill.yaml']) {
    writeFileSync(join(dir, f), readFileSync(join(dir, f), 'utf8').replace(/\n\s+- tool-ref/, '').replace(/(toolReferenceIds|bundledTools):\n/, '$1: []\n'));
  }
  cpSync(join(dir, 'personas', 'acme'), join(dir, 'personas', 'brand-two'), { recursive: true });
  writeFileSync(join(dir, 'personas', 'brand-two', 'persona.yaml'), readFileSync(join(dir, 'personas', 'brand-two', 'persona.yaml'), 'utf8').replace('persona-ref', 'persona-ref-2').replace('name: Acme', 'name: Brand Two'));
  commit(dir);

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.imported, 3); // skill (new text, tool removed), agent (tool removed), new persona
  assert.deepEqual(out.deleted, ['tools/lookup-order']);
  assert.deepEqual([out.remaining.creates, out.remaining.updates, out.remaining.deletes], [[], [], []]);
  assert.equal(out.deployedTag.tag, 'cgy/deployed/dev');
  assert.equal(git(dir, 'rev-parse', 'cgy/deployed/dev').trim(), git(dir, 'rev-parse', 'HEAD').trim());

  // Existing skill replaced, new persona created; the copy-and-relink strategy is never used on existing resources.
  const strategies = Object.fromEntries((fake.merges[0]?.strategies ?? []).map((s) => [s._id, s.identityConflictStrategy]));
  assert.deepEqual(Object.values(strategies).sort(), ['re-identify', 'replace', 'replace']);
  assert.ok(fake.requests.includes(`DELETE /v1/tools/${dbId('aiAgentV2Tool:tool-ref')}`));
  assert.ok(fake.deletedPackages > 0, 'uploaded package cleaned up');

  // Nothing left to do afterwards.
  const again = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(again.exitCode, 0);
});

test('a renamed resource (moved folder, same referenceId) is replaced, not deleted', async () => {
  const dir = project();
  // The skill moves to another folder under a new name, with an empty `bundledTools:` (no value).
  cpSync(join(dir, 'skills', 'refunds'), join(dir, 'skills', 'bananas'), { recursive: true });
  rmSync(join(dir, 'skills', 'refunds'), { recursive: true });
  const file = join(dir, 'skills', 'bananas', 'skill.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('name: refunds', 'name: bananas').replace(/bundledTools:\n\s+- tool-ref\n/, 'bundledTools:\n'));
  commit(dir);

  const plan = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout);
  assert.deepEqual([plan.creates, plan.deletes], [[], []]);
  assert.deepEqual(plan.renames, [{ resource: 'skills/bananas', from: 'skills/refunds', files: [{ path: 'skills/bananas/skill.yaml', change: 'changed' }] }]);
  const text = await runCli(['plan'], { cwd: dir, env });
  assert.match(text.stderr + text.stdout, /^ {2}> skills\/refunds -> skills\/bananas {2}\(skill\.yaml\)$/m);
  assert.match(text.stderr + text.stdout, /0 to create, 0 to update, 1 to rename, 0 to delete/);

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.deleted, [], 'the skill is not deleted after it was replaced');
  assert.ok(!fake.requests.some((q) => q.startsWith('DELETE /v1/skills')));
  assert.deepEqual([out.remaining.creates, out.remaining.updates, out.remaining.deletes], [[], [], []]);
});

test('moving only the folder is reported, not applied: the folder follows the name', async () => {
  const dir = project();
  cpSync(join(dir, 'skills', 'refunds'), join(dir, 'skills', 'money-back'), { recursive: true });
  rmSync(join(dir, 'skills', 'refunds'), { recursive: true });
  commit(dir);
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.imported, 0);
  assert.deepEqual(out.deleted, []);
  assert.match(out.unsupported[0].reason, /only the folder changed.*skills\/refunds/);
});

test('apply re-saves the Code nodes of imported flows so the platform compiles them', async () => {
  const dir = project();
  writeFileSync(join(dir, 'flows', 'lookup-order', 'code', 'find-order-nodecode.ts'), 'input.x = 42;');
  commit(dir);
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).compiledCodeNodes, 1);
  assert.deepEqual(fake.compiled, ['Find Order']);
});

test('a locale the environment does not have is created before the import', async () => {
  const dir = project();
  mkdirSync(join(dir, 'project', 'locales'), { recursive: true });
  writeFileSync(join(dir, 'project', 'locales', 'de-de.yaml'), '$kind: locale\nname: de-DE\nnluLanguage: de-DE\nprimary: false\n');
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'Changed with the locale.');
  commit(dir);
  const before = fake.locales.length;
  try {
    const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.localesCreated, ['de-DE']);
    assert.deepEqual(out.unsupported, []);
    assert.deepEqual(fake.locales.map((l) => l.name), ['en-US', 'de-DE']);
    assert.equal(fake.merges.length, 1, 'the import ran after the locale existed');
    const again = await runCli(['--json', 'plan'], { cwd: dir, env });
    assert.equal(JSON.parse(again.stdout).creates.length, 0, 'nothing left to create');
  } finally {
    fake.locales.length = before;
  }
});

test('a Code node that does not compile fails the apply (exit 1): the platform saves it and only marks it', async () => {
  const dir = project();
  writeFileSync(join(dir, 'flows', 'lookup-order', 'code', 'find-order-nodecode.ts'), 'const x: = ; // SYNTAX ERROR');
  commit(dir);
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1, r.stdout + r.stderr);
  const error = JSON.parse(r.stdout).error;
  assert.equal(error.code, 'apply.code_error');
  assert.match(error.message, /'Find Order' in Flow/);
  assert.equal(error.details.nodes.length, 1);
  assert.equal(error.details.nodes[0].node, 'Find Order');
  // The same document says what was applied before the failure.
  const result = JSON.parse(r.stdout).result;
  assert.ok(result.imported > 0, JSON.stringify(result));
  // The node was saved (compiled with an error) before the apply stopped.
  assert.equal(result.compiledCodeNodes, 1);
  assert.equal(result.deployRecord.skipped, 'the apply stopped before it was recorded');
});

test('a new connection needs its credentials before anything changes', async () => {
  const dir = project();
  cpSync(join(dir, 'connections', 'open-ai'), join(dir, 'connections', 'crm'), { recursive: true });
  const p = join(dir, 'connections', 'crm', 'connection.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('conn-ref', 'conn-crm').replace('name: Open AI', 'name: CRM').replace('CGY_CONNECTION_OPEN_AI_APIKEY', 'CRM_KEY'));
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), '1. Ask.\n2. Refund.\n3. Thank.');
  commit(dir);

  const missing = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /Missing environment variable for new connection connections\/crm\/connection\.yaml: CRM_KEY/);
  assert.equal(fake.merges.length, 0, 'nothing imported');

  const before = fake.requests.length;
  const ok = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env: { ...env, CRM_KEY: 'crm-secret' } });
  assert.equal(ok.exitCode, 0, ok.stdout + ok.stderr);
  assert.deepEqual(fake.credentialPatches, [{ id: dbId('connection:conn-crm'), fields: { apiKey: 'crm-secret' } }]);
  // The new connection was imported without credentials, never the secret.
  assert.ok(!JSON.stringify(fake.merges).includes('crm-secret'));
  // First the connection, then its credentials, then the rest: importing an LLM checks its connection works.
  const steps = fake.requests
    .slice(before)
    .filter((q) => /^POST .*\/merge$|^PATCH \/v2\.0\/connections/.test(q)).map((q) => (q.includes('merge') ? 'import' : 'credentials'));
  assert.deepEqual(steps, ['import', 'credentials', 'import']);
  assert.deepEqual(fake.merges.map((m) => m.strategies.length), [1, 1]);
  assert.deepEqual(JSON.parse(ok.stdout).remaining.updates, [], 'a custom variable name is not a difference');

  // A later pull keeps the hand-chosen variable name.
  const pulled = await runCli(['pull', '--force'], { cwd: dir, env });
  assert.equal(pulled.exitCode, 0, pulled.stderr);
  assert.match(readFileSync(p, 'utf8'), /apiKey: \$\{env:CRM_KEY\}/);
});

test('without --yes nothing is sent, also when the plan is empty: credentials wait for the confirmation', async () => {
  const dir = project();
  const withKey = { ...env, CGY_CONNECTION_OPEN_AI_APIKEY: 'rotated' };
  const shown = await runCli(['apply'], { cwd: dir, env: withKey });
  assert.equal(shown.exitCode, 2, shown.stdout + shown.stderr);
  assert.match(shown.stdout, /No changes to resource files\.\nCredentials to set \(their variables are set\): connections\/open-ai\/connection\.yaml/);
  assert.match(shown.stderr, /Re-run with --yes to set these credentials/);
  assert.deepEqual(fake.credentialPatches, [], 'nothing was sent');
  const json = await runCli(['--json', 'apply'], { cwd: dir, env: withKey });
  const error = JSON.parse(json.stdout).error;
  assert.equal(error.code, 'apply.not_confirmed');
  assert.deepEqual(error.details.credentialsToSet, ['connections/open-ai/connection.yaml']);
  // #66 A1: whether drift was checked is in the same error.
  assert.deepEqual(Object.keys(error.details).sort(), ['credentialsToSet', 'drift']);
  assert.deepEqual(fake.credentialPatches, [], 'nothing was sent');

  // Without the variable there is nothing to confirm.
  const nothing = await runCli(['apply'], { cwd: dir, env });
  assert.equal(nothing.exitCode, 0, nothing.stdout + nothing.stderr);
  assert.deepEqual(fake.credentialPatches, []);
});

test('credentials of existing connections are set whenever the variables are present (rotation)', async () => {
  const dir = project();
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env: { ...env, CGY_CONNECTION_OPEN_AI_APIKEY: 'rotated' } });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).credentialsSet, ['connection:conn-ref']);
  assert.equal(fake.merges.length, 0, 'no file changes, nothing imported');
});

test('existing connections keep their credentials unless the variable is set', async () => {
  const dir = project();
  const p = join(dir, 'connections', 'open-ai', 'connection.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('name: Open AI', 'name: Open AI (renamed)'));
  commit(dir);
  const kept = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(kept.exitCode, 0, kept.stdout + kept.stderr);
  const keptOut = JSON.parse(kept.stdout);
  assert.deepEqual(keptOut.credentialsKept, ['connections/open-ai/connection.yaml']);
  // The rename cannot be applied; it is reported up front, so verification does not fail on it.
  assert.match(keptOut.unsupported[0].reason, /other than credentials/);
  assert.deepEqual(keptOut.remaining.updates, []);
  assert.deepEqual(fake.credentialPatches, []);
  assert.equal(fake.merges.length, 0, 'existing connections are never imported');

  const set = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env: { ...env, CGY_CONNECTION_OPEN_AI_APIKEY: 'rotated' } });
  assert.deepEqual(JSON.parse(set.stdout).credentialsSet, ['connection:conn-ref']);
  assert.deepEqual(fake.credentialPatches, [{ id: dbId('connection:conn-ref'), fields: { apiKey: 'rotated' } }]);
});

test('apply refuses broken references before any change', async () => {
  const dir = project();
  rmSync(join(dir, 'tools', 'lookup-order'), { recursive: true });
  commit(dir);
  const before = fake.requests.length;
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  const err = JSON.parse(r.stdout).error;
  assert.equal(err.code, 'apply.broken_references');
  assert.deepEqual(err.details.issues.map((i: { path: string }) => i.path), ['agents/acme-support/agent.yaml', 'skills/refunds/skill.yaml']);
  assert.equal(fake.requests.length, before, 'no API call');
});

test('apply from uncommitted files deploys them, but warns that the deployed tag is not set', async () => {
  const dir = project();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'uncommitted');
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).deployedTag.skipped, 'uncommitted changes: what was deployed is not a commit');
  const text = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(text.exitCode, 0, text.stdout + text.stderr);
  assert.match(text.stderr, /^Warning: cgy\/deployed\/dev not set: uncommitted changes.*pull cannot merge/m);
});

test('protected environments refuse uncommitted changes before any API call', async () => {
  const dir = project(true);
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), 'uncommitted');
  const before = fake.requests.length;
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.stdout).error.code, 'apply.dirty');
  assert.equal(fake.requests.length, before);
});

test('a resource the platform already removed (404 on delete) counts as deleted', async () => {
  const dir = project();
  rmSync(join(dir, 'agents'), { recursive: true });
  rmSync(join(dir, 'personas'), { recursive: true });
  commit(dir);
  fake.personasGoWithAgents = true;
  try {
    const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).deleted, ['agents/acme-support', 'personas/acme']);
  } finally {
    fake.personasGoWithAgents = false;
  }
});

test('deleting the default LLM fails with a hint and reports what was applied', async () => {
  fake.state = (fake.state ?? []).map((d) => (d.type === 'largeLanguageModel' ? { ...d, doc: { ...d.doc, isDefault: true } } : d));
  const dir = project();
  const llm = join(dir, 'llms', 'gpt-4o-mini', 'llm.yaml');
  writeFileSync(llm, readFileSync(llm, 'utf8').replace('$kind: largeLanguageModel\n', '$kind: largeLanguageModel\nisDefault: true\n'));
  commit(dir);
  rmSync(join(dir, 'llms', 'gpt-4o-mini'), { recursive: true });
  const agent = join(dir, 'agents', 'acme-support', 'agent.yaml');
  writeFileSync(agent, readFileSync(agent, 'utf8').replace('largeLanguageModelReferenceId: llm-ref', 'largeLanguageModelReferenceId: ""'));
  commit(dir);
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  const err = JSON.parse(r.stdout).error;
  assert.equal(err.code, 'apply.delete_failed');
  assert.match(err.hint, /default LLM/);
});
