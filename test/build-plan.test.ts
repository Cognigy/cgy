import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { unpack } from '../src/api/packages.js';
import { buildPackage } from '../src/project/build.js';
import { MANAGED_ROOTS } from '../src/project/files.js';
import { loadProjectDocs } from '../src/project/loader.js';
import { normalizePackage, type NormalizedDoc } from '../src/project/normalize.js';
import { computePlan } from '../src/project/plan.js';
import { writeFileSet } from '../src/project/writer.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage, sampleProjectFiles, sampleSettings } from './fixtures/package.js';
import { settingsDoc } from '../src/project/settings.js';
import { runCli } from './helpers.js';

/** Writes the sample project's files into a fresh folder, as `cgy pull` would. */
function pulledFolder(seed = 'a'): string {
  const root = mkdtempSync(join(tmpdir(), 'cgy-files-'));
  writeFileSet(root, sampleProjectFiles(seed), MANAGED_ROOTS);
  return root;
}

/** What the files can carry: connection credentials are placeholders, not values. */
function withPlaceholders(docs: NormalizedDoc[]): NormalizedDoc[] {
  return docs.map((d) =>
    d.type === 'connection'
      ? { ...d, doc: { ...d.doc, fields: { apiKey: '${env:CGY_CONNECTION_OPEN_AI_APIKEY}' } } }
      : d,
  );
}

test('files load back into exactly the documents they were rendered from', () => {
  const docs = [...normalizePackage(samplePackage()), settingsDoc(sampleSettings())].sort((a, b) => a.key.localeCompare(b.key));
  assert.deepEqual(loadProjectDocs(pulledFolder()), withPlaceholders(docs));
});

test('build -> normalize gives the same documents (local round trip)', () => {
  const loaded = loadProjectDocs(pulledFolder());
  const built = buildPackage(loaded, { cognigyVersion: '2026.24.1' });
  const again = normalizePackage(built);
  // Project settings are set through the API, never packaged.
  const expected = loaded.filter((d) => d.type !== 'projectSettings').map((d) => (d.type === 'connection' ? { ...d, doc: { ...d.doc, fields: {} } } : d));
  assert.deepEqual(again, expected);
});

test('built packages: fresh unique ids, consistent locale ids, no compiled code, index.json', () => {
  const built = buildPackage(loadProjectDocs(pulledFolder()), { cognigyVersion: '2026.24.1', name: 'acme' });
  const names = Object.keys(built).filter((n) => n !== 'index.json');
  const ids = names.map((n) => n.split('/')[1] as string);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[0-9a-f]{24}$/);

  const locale = Object.entries(built).find(([n]) => n.startsWith('locale/'))?.[1] as { _id: string; referenceId: string };
  const agent = Object.entries(built).find(([n]) => n.startsWith('aiAgentV2/'))?.[1] as { localizedData: Array<{ localeReferenceId: string }> };
  const flow = Object.entries(built).find(([n]) => n.startsWith('flow/'))?.[1] as { localizedData: Array<{ localeReference: string }> };
  assert.match(locale.referenceId, /^[0-9a-f-]{36}$/);
  assert.equal(agent.localizedData[0]?.localeReferenceId, locale.referenceId, 'agents use the locale referenceId');
  assert.equal(flow.localizedData[0]?.localeReference, locale._id, 'flows use the locale _id');

  const speech = Object.entries(built).find(([n]) => n.startsWith('vgProjectSpeechSettings/'));
  assert.equal((speech?.[1] as { vgSourceId: string }).vgSourceId, `vgProjectSpeechSettings@vgProjectSpeechSettings/${speech?.[0].split('/')[1]}`);

  const text = JSON.stringify(built);
  assert.ok(!text.includes('transpiled'));
  assert.ok(!text.includes('encrypted-value'));
  const index = built['index.json'] as Record<string, unknown>;
  assert.equal(index.cognigyVersion, '2026.24.1');
  assert.equal(index.type, 'package');
  assert.equal(index.name, 'acme');
});

test('loader reports bad files together', () => {
  const root = pulledFolder();
  writeFileSync(join(root, 'tools', 'lookup-order', 'tool.yaml'), 'name: no kind\n');
  writeFileSync(join(root, 'skills', 'refunds', 'skill.yaml'), '$kind: skill\nname: wrong kind\n');
  rmSync(join(root, 'agents', 'acme-support', 'instructions.md'));
  cpSync(join(root, 'personas', 'acme'), join(root, 'personas', 'acme-copy'), { recursive: true });
  assert.throws(
    () => loadProjectDocs(root),
    (e: unknown) => {
      const issues = (e as { details: { issues: Array<{ path: string; message: string }> } }).details.issues.map((i) => `${i.path}: ${i.message}`);
      assert.deepEqual(issues, [
        "agents/acme-support/agent.yaml: $file 'instructions.md' not found (agents/acme-support/instructions.md)",
        'personas/acme/persona.yaml: same resource as personas/acme-copy/persona.yaml (aiAgentV2Persona:persona-ref)',
        "skills/refunds/skill.yaml: unknown kind 'skill'",
        'tools/lookup-order/tool.yaml: missing `$kind:`',
      ]);
      return true;
    },
  );
});

test('computePlan compares YAML by content: quoting, key order and indentation are not changes', () => {
  const actual = new Map([['flows/f/nodes/n.yaml', '$kind: nodeData\ncomment: Added by Phil\nlabel: Apply\nconfig:\n  a: 1\n']]);
  const sameValue = new Map([['flows/f/nodes/n.yaml', '$kind: nodeData\nlabel: "Apply"\nconfig: { a: 1 }\ncomment: "Added by Phil"\n']]);
  assert.deepEqual(computePlan(sameValue, actual).updates, []);
  const realChange = new Map([['flows/f/nodes/n.yaml', '$kind: nodeData\ncomment: Added by Phil!\nlabel: Apply\nconfig:\n  a: 1\n']]);
  assert.equal(computePlan(realChange, actual).updates.length, 1);
  // An empty list is the same as no list (the platform drops some empty lists).
  const withEmpty = new Map([['skills/s/skill.yaml', '$kind: aiAgentV2Skill\nbundledTools: []\nname: s\n']]);
  const without = new Map([['skills/s/skill.yaml', '$kind: aiAgentV2Skill\nname: s\n']]);
  assert.deepEqual(computePlan(withEmpty, without).updates, []);
  // Markdown and code stay exact.
  const md = (text: string) => new Map([['skills/s/instructions.md', text]]);
  assert.equal(computePlan(md('Line'), md('Line ')).updates.length, 1);
});

test('computePlan groups file changes by resource', () => {
  const actual = new Map([
    ['agents/a/agent.yaml', '1'],
    ['agents/a/instructions.md', 'old'],
    ['tools/t/tool.yaml', 't'],
    ['project/locales/en-us.yaml', 'l'],
  ]);
  const desired = new Map([
    ['agents/a/agent.yaml', '1'],
    ['agents/a/instructions.md', 'new'],
    ['agents/a/description.md', 'added'],
    ['skills/s/skill.yaml', 's'],
    ['project/locales/en-us.yaml', 'l'],
    ['skills/.gitkeep', ''],
  ]);
  const plan = computePlan(desired, actual);
  assert.deepEqual(plan.creates.map((c) => c.resource), ['skills/s']);
  assert.deepEqual(plan.updates, [{ resource: 'agents/a', files: [{ path: 'agents/a/description.md', change: 'added' }, { path: 'agents/a/instructions.md', change: 'changed' }] }]);
  assert.deepEqual(plan.deletes.map((d) => d.resource), ['tools/t']);
  assert.equal(plan.unchanged, 1);
});

// --- cgy plan and cgy build against the fake server ---------------------------------

const fake = new FakeCognigy();
fake.pkg = () => samplePackage('z');
before(() => fake.start());
after(() => fake.stop());
const env = { CGY_DEV_API_KEY: KEY, CGY_PROD_API_KEY: KEY, PROD_MODEL: 'big-model' };

function project(): string {
  const dir = pulledFolder('a');
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    [
      'version: 1',
      'project: acme',
      'environments:',
      '  dev:',
      `    baseUrl: ${fake.baseUrl}`,
      `    projectRef: "${PROJECT_ID}"`,
      '    apiKey: ${env:CGY_DEV_API_KEY}',
      '  prod:',
      `    baseUrl: ${fake.baseUrl}`,
      `    projectRef: "${PROJECT_ID}"`,
      '    apiKey: ${env:CGY_PROD_API_KEY}',
      'overrides:',
      '  prod:',
      '    llms/gpt-4o-mini/llm.yaml:',
      '      modelType: ${env:PROD_MODEL}',
      '',
    ].join('\n'),
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

test('plan: no changes right after a pull; exit 0 even with --detailed-exitcode', async () => {
  const dir = project();
  const r = await runCli(['--json', '--env', 'dev', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.deepEqual([plan.creates, plan.updates, plan.deletes], [[], [], []]);
  assert.equal(plan.unchanged, 10); // agent, persona, skill, tool, llm, connection, flow, locale, speech settings, project settings
  assert.deepEqual(plan.notManaged, { simulation: 1 });
  const text = await runCli(['--env', 'dev', 'plan'], { cwd: dir, env });
  assert.match(text.stdout, /^No changes \(10 resources unchanged\)\.$/m);
  // pull, validate and plan count the same resources.
  const validated = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(JSON.parse(validated.stdout).resources, 10);
});

test('plan: edited, added and removed resources; exit 4 with --detailed-exitcode, silently', async () => {
  const dir = project();
  writeFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), '1. Ask.\n2. Refund.\n3. Thank.');
  rmSync(join(dir, 'tools', 'lookup-order'), { recursive: true });
  cpSync(join(dir, 'personas', 'acme'), join(dir, 'personas', 'brand-two'), { recursive: true });
  writeFileSync(join(dir, 'personas', 'brand-two', 'persona.yaml'), readFileSync(join(dir, 'personas', 'brand-two', 'persona.yaml'), 'utf8').replace('persona-ref', 'persona-ref-2'));

  const r = await runCli(['--json', '--env', 'dev', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(r.exitCode, 4);
  assert.equal(r.stderr, '');
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.creates.map((c: { resource: string }) => c.resource), ['personas/brand-two']);
  assert.deepEqual(plan.updates, [{ resource: 'skills/refunds', files: [{ path: 'skills/refunds/instructions.md', change: 'changed' }] }]);
  assert.deepEqual(plan.deletes.map((d: { resource: string }) => d.resource), ['tools/lookup-order']);

  const md = await runCli(['--env', 'dev', 'plan', '--format', 'markdown'], { cwd: dir, env });
  assert.equal(md.exitCode, 0);
  assert.match(md.stdout, /^### Plan for 'dev' \(Acme\)/);
  assert.match(md.stdout, /\| ✏️ update \| `skills\/refunds` \| `instructions\.md` \|/);
  assert.match(md.stdout, /\| 🗑️ delete \| `tools\/lookup-order` \| \|/);
});

test('plan applies the environment overrides before comparing', async () => {
  const dir = project();
  const r = await runCli(['--json', '--env', 'prod', 'plan'], { cwd: dir, env });
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.overridden, ['llms/gpt-4o-mini/llm.yaml']);
  assert.deepEqual(plan.updates.map((u: { resource: string }) => u.resource), ['llms/gpt-4o-mini']);
});

test('plan fails on broken files before calling the API', async () => {
  const dir = project();
  writeFileSync(join(dir, 'tools', 'lookup-order', 'tool.yaml'), 'oops: [');
  const before = fake.requests.length;
  const r = await runCli(['--env', 'dev', 'plan'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /tools\/lookup-order\/tool\.yaml: invalid YAML/);
  assert.equal(fake.requests.length, before);
});

test('plan --trusted-ref: refuses, before any API call, when the branch changes where the key goes', async () => {
  const dir = project();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  git('commit', '-q', '--allow-empty', '-m', 'empty');
  git('tag', 'empty');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
  const yaml = readFileSync(join(dir, 'cognigy.yaml'), 'utf8');
  const refused = async (ref: string, code = 'config.untrusted_connection') => {
    const before = fake.requests.length;
    const r = await runCli(['--json', '--env', 'dev', 'plan', '--trusted-ref', ref], { cwd: dir, env });
    assert.equal(r.exitCode, 1, r.stdout);
    assert.equal(fake.requests.length, before, 'nothing was sent');
    const { error } = JSON.parse(r.stdout);
    assert.equal(error.code, code);
    return error;
  };

  // Same connection settings (a trailing slash is the same URL): the plan runs.
  writeFileSync(join(dir, 'cognigy.yaml'), yaml.replace(`baseUrl: ${fake.baseUrl}`, `baseUrl: ${fake.baseUrl}/`));
  const ok = await runCli(['--env', 'dev', 'plan', '--trusted-ref', 'main'], { cwd: dir, env });
  assert.equal(ok.exitCode, 0, ok.stderr);

  // The files as they are count, committed or not.
  writeFileSync(join(dir, 'cognigy.yaml'), yaml.replace(`baseUrl: ${fake.baseUrl}`, 'baseUrl: https://elsewhere.example.com'));
  const moved = await refused('main');
  assert.deepEqual(moved.details.changed, [{ field: 'baseUrl', branch: 'https://elsewhere.example.com', trusted: fake.baseUrl }]);
  // AI clients follow hints: the hint must not tell them to merge.
  assert.match(moved.hint, /^A reviewer checks this change and merges the pull request/);
  assert.match(moved.message, /changes the connection of 'dev': baseUrl https:\/\/elsewhere\.example\.com \(main: /);

  writeFileSync(join(dir, 'cognigy.yaml'), yaml.replace('apiKey: ${env:CGY_DEV_API_KEY}', 'apiKey: ${env:CGY_PROD_API_KEY}'));
  assert.deepEqual((await refused('main')).details.changed, [{ field: 'apiKey', branch: '${env:CGY_PROD_API_KEY}', trusted: '${env:CGY_DEV_API_KEY}' }]);

  // Another project the key can read: its resources would be listed in the pull request.
  writeFileSync(join(dir, 'cognigy.yaml'), yaml.replace(`projectRef: "${PROJECT_ID}"`, 'projectRef: Other'));
  assert.deepEqual((await refused('main')).details.changed, [{ field: 'projectRef', branch: 'Other', trusted: PROJECT_ID }]);

  // Nothing to check against: no cognigy.yaml, or no such environment, at the ref.
  writeFileSync(join(dir, 'cognigy.yaml'), yaml);
  assert.match((await refused('empty')).message, /cognigy\.yaml does not exist at empty/);
  git('checkout', '-q', 'main');
  writeFileSync(join(dir, 'cognigy.yaml'), yaml.replace('  dev:', '  test:'));
  git('commit', '-q', '-am', 'no dev');
  git('checkout', '-q', 'feature');
  assert.match((await refused('main')).message, /has no environment 'dev'/);

  // A tag named like the remote-tracking branch: git would take the tag, so
  // whoever can push tags would decide the baseline. Refused; the full name works.
  writeFileSync(join(dir, 'cognigy.yaml'), yaml);
  git('update-ref', 'refs/remotes/origin/main', 'main~1');
  writeFileSync(join(dir, 'cognigy.yaml'), yaml.replace(`baseUrl: ${fake.baseUrl}`, 'baseUrl: https://elsewhere.example.com'));
  git('commit', '-q', '-am', 'elsewhere');
  git('tag', 'origin/main');
  assert.match((await refused('origin/main', 'config.trusted_ref_ambiguous')).hint, /refs\/remotes\/origin\/main/);
  assert.deepEqual((await refused('refs/remotes/origin/main')).details.changed.map((c: { field: string }) => c.field), ['baseUrl']);

  // A ref the clone does not have, or that is an option.
  assert.equal((await refused('origin/no-such-branch', 'config.trusted_ref_missing')).hint.includes('fetch-depth: 0'), true);
  await refused('--output=x', 'config.trusted_ref_missing');
});

test('build writes a package zip without credentials', async () => {
  const dir = project();
  const r = await runCli(['--json', 'build', '--out', 'out.zip'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).resources, 9); // resources as plan counts them, without the endpoint and project settings (not packaged)
  const files = unpack(readFileSync(join(dir, 'out.zip')));
  assert.equal(Object.keys(files).length, 16); // + index.json
  assert.ok(!JSON.stringify(files).includes('${env:'));
});
