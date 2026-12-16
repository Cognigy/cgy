import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { parse } from 'yaml';
import { endpointBody, normalizeEndpoint } from '../src/project/endpoints.js';
import { normalizePackage } from '../src/project/normalize.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

const SNAPSHOT = '5'.repeat(24);

/** An endpoint as GET /endpoints/{id} returns it. */
function restEndpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _id: 'e'.repeat(24),
    name: 'Support REST',
    channel: 'rest',
    targetType: 'agent',
    agentId: 'agent-ref',
    flowId: '',
    localeId: 'locale-ref-en',
    URLToken: 'secret-url-token',
    entrypoint: PROJECT_ID,
    active: true,
    nluConnectorId: 'cognigy',
    settings: { pageToken: 'real-token', mode: 'x' },
    dashbotApikey: '',
    transformer: { transformer: 'createRestTransformer({});', transpiledTransformer: 'compiled', abortOnError: false },
    orgDataPrivacySettings: { enabled: false },
    createdAt: 1,
    createdBy: 'u',
    lastChanged: 2,
    lastChangedBy: 'u',
    ...overrides,
  };
}

test('normalizeEndpoint: environment-specific fields go, the locale by name, secrets as placeholders', () => {
  const d = normalizeEndpoint(restEndpoint(), new Map([['locale-ref-en', 'en-US']]));
  assert.equal(d.key, 'endpoint:Support REST');
  for (const f of ['_id', 'URLToken', 'entrypoint', 'createdAt', 'lastChanged', 'orgDataPrivacySettings']) assert.ok(!(f in d.doc), f);
  assert.equal(d.doc.localeId, 'locale:en-US');
  assert.equal(d.doc.agentId, 'agent-ref', 'agents are referenced by referenceId, the same everywhere');
  assert.deepEqual(d.doc.settings, { pageToken: '${env:CGY_ENDPOINT_SUPPORT_REST_PAGETOKEN}', mode: 'x' });
  assert.deepEqual(d.doc.transformer, { transformer: 'createRestTransformer({});', abortOnError: false });
  const on = normalizeEndpoint(restEndpoint({ transformer: { transformer: 'x', inputTransformerEnabled: true, notifyTransformerEnabled: false } }), new Map());
  assert.deepEqual(on.doc.transformer, { transformer: 'x', inputTransformerEnabled: true }, 'switches that are off are left out');
});

test('endpointBody: the locale back to this project, never the entrypoint', () => {
  const body = endpointBody({ $kind: 'endpoint', name: 'x', localeId: 'locale:en-US', entrypoint: 'y', active: true }, new Map([['en-US', 'other-ref']]));
  assert.deepEqual(body, { name: 'x', localeId: 'other-ref', active: true });
  assert.deepEqual(endpointBody({ name: 'x', transformer: { transformer: 'y', inputTransformerEnabled: true } }, new Map()).transformer, {
    transformer: 'y',
    inputTransformerEnabled: true,
    outputTransformerEnabled: false,
    finalPingTransformerEnabled: false,
  });
  assert.throws(() => endpointBody({ name: 'x', localeId: 'locale:de-DE' }, new Map()), /no locale 'de-DE'/);
});

// --- through the CLI, against the fake API ------------------------------------------

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.endpoints = [restEndpoint({ entrypoint: SNAPSHOT })];
});
const env = { CGY_DEV_API_KEY: KEY };

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' }).toString();
}

async function pulled(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-endpoints-'));
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  const r = await runCli(['pull', '--force'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'pulled');
  return dir;
}

test('pull writes endpoints/<name>/endpoint.yaml and transformer.ts; plan then shows nothing', async () => {
  const dir = await pulled();
  const file = parse(readFileSync(join(dir, 'endpoints/support-rest/endpoint.yaml'), 'utf8'));
  assert.equal(file.$kind, 'endpoint');
  assert.deepEqual(file.transformer.transformer, { $file: 'transformer.ts' });
  assert.equal(readFileSync(join(dir, 'endpoints/support-rest/transformer.ts'), 'utf8'), 'createRestTransformer({});');
  assert.ok(!readFileSync(join(dir, 'endpoints/support-rest/endpoint.yaml'), 'utf8').includes('real-token'), 'secrets are never written');
  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stdout);
});

test('apply: an endpoint is updated by name through the API; its entrypoint (release) is left alone', async () => {
  const dir = await pulled();
  writeFileSync(join(dir, 'endpoints/support-rest/transformer.ts'), 'createRestTransformer({ /* v2 */ });');
  const f = join(dir, 'endpoints/support-rest/endpoint.yaml');
  writeFileSync(f, readFileSync(f, 'utf8').replace('active: true', 'active: false'));
  git(dir, 'commit', '-qam', 'change');

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.endpointsSaved, ['endpoints/support-rest']);
  assert.equal(out.imported, 0, 'endpoints are never imported by package');
  const e = fake.endpoints[0] as Record<string, unknown>;
  assert.equal(e.active, false);
  assert.equal((e.transformer as Record<string, unknown>).transformer, 'createRestTransformer({ /* v2 */ });');
  assert.equal(e.entrypoint, SNAPSHOT);
  assert.equal((e.settings as Record<string, unknown>).pageToken, 'real-token', 'a secret whose variable is not set is kept');
  assert.equal(e.localeId, 'locale-ref-en');
  assert.deepEqual([out.remaining.creates, out.remaining.updates, out.remaining.deletes], [[], [], []]);
});

test('apply: a new endpoint needs its secrets before anything changes; then it is created; a removed one is deleted', async () => {
  const dir = await pulled();
  cpSync(join(dir, 'endpoints/support-rest'), join(dir, 'endpoints/second'), { recursive: true });
  const f = join(dir, 'endpoints/second/endpoint.yaml');
  writeFileSync(f, readFileSync(f, 'utf8').replace('name: Support REST', 'name: Second'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'second');

  const missing = await runCli(['apply', '--yes'], { cwd: dir, env });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /Missing environment variable for new endpoint endpoints\/second\/endpoint\.yaml: CGY_ENDPOINT_SUPPORT_REST_PAGETOKEN/);
  assert.equal(fake.endpoints.length, 1, 'nothing changed');

  const ok = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env: { ...env, CGY_ENDPOINT_SUPPORT_REST_PAGETOKEN: 'tok-2' } });
  assert.equal(ok.exitCode, 0, ok.stdout + ok.stderr);
  const created = fake.endpoints.find((e) => e.name === 'Second') as Record<string, unknown>;
  assert.ok(created);
  assert.equal((created.settings as Record<string, unknown>).pageToken, 'tok-2');
  assert.equal(created.localeId, 'locale-ref-en');
  assert.equal(created.entrypoint, PROJECT_ID, 'no entrypoint sent: the platform sets the project');

  rmSync(join(dir, 'endpoints/second'), { recursive: true });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'remove');
  const removed = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(removed.exitCode, 0, removed.stdout + removed.stderr);
  assert.deepEqual(JSON.parse(removed.stdout).deleted, ['endpoints/second']);
  assert.deepEqual(fake.endpoints.map((e) => e.name), ['Support REST']);
});

test('a protected environment refuses to delete an endpoint unless --delete-endpoints', async () => {
  const dir = await pulled();
  const config = join(dir, 'cognigy.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '    protected: true\n');
  rmSync(join(dir, 'endpoints'), { recursive: true });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'endpoints removed by mistake');

  const refused = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(refused.exitCode, 1, refused.stdout);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'apply.endpoint_delete');
  assert.match(error.message, /would delete the endpoint 'Support REST'/);
  assert.deepEqual(error.details.endpoints, ['endpoints/support-rest']);
  assert.equal(fake.endpoints.length, 1, 'nothing changed');

  const deleted = await runCli(['--json', 'apply', '--yes', '--delete-endpoints'], { cwd: dir, env });
  assert.equal(deleted.exitCode, 0, deleted.stdout + deleted.stderr);
  assert.deepEqual(fake.endpoints, []);
});

test('validate: an endpoint must serve an agent or flow that is in the files', async () => {
  const dir = await pulled();
  const f = join(dir, 'endpoints/support-rest/endpoint.yaml');
  writeFileSync(f, readFileSync(f, 'utf8').replace('agentId: agent-ref', 'agentId: gone'));
  const r = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(JSON.parse(r.stdout).error.details.issues, [{ path: 'endpoints/support-rest/endpoint.yaml', message: 'agentId points at agent gone, which is not in the files' }]);
  assert.ok(existsSync(f));
});

test('plan: transformer switches that are off equal missing ones (newer endpoints have more)', async () => {
  const dir = await pulled();
  fake.endpoints[0] = { ...fake.endpoints[0], transformer: { ...(fake.endpoints[0]?.transformer as object), injectTransformerEnabled: false, notifyTransformerEnabled: false } };
  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stdout);
});
