// Integration check: the sample project through the pipeline's commands (M5).
//
//   npm run build && node --env-file=.env test/integration/sample.mjs
//
// examples/acme-support, deployed the way the pipeline templates deploy it
// (docs/guide/pipelines.md), into two new projects 'staging' and 'prod' that
// get the source project's LLM and connection (B is only read; the sample uses
// B's connection referenceId, so the copied connection's key is used):
//
//   plan; apply, test, release staging; apply prod, release prod (to the
//   candidate endpoint), test --candidate; promote; then the customers'
//   endpoint answers from the knowledge store that came from git.
//
// Deletes both projects, also when a step fails.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from '../../dist/api/client.js';
import { deletePackageQuietly, exportPackage, importGraph, mergePackage, uploadPackage } from '../../dist/api/packages.js';
import { zipFiles } from '../../dist/project/build.js';

/** The one JSON document of a run; an error's `result` (what a failed apply did) is read like a result, `error` kept. */
function flatten(doc) {
  return doc && doc.error && doc.result ? { ...doc.result, error: doc.error } : doc;
}

if (!process.env.CGY_SPIKE_BASE_URL || !process.env.CGY_SPIKE_API_KEY) {
  console.log('skipped: CGY_SPIKE_BASE_URL / CGY_SPIKE_API_KEY not set');
  process.exit(0);
}
const B = process.env.CGY_IT_SOURCE_PROJECT_ID;
if (!B) {
  console.log('skipped: CGY_IT_SOURCE_PROJECT_ID not set (a project to copy from; it is only read)');
  process.exit(0);
}
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });
const endpointOrigin = process.env.CGY_IT_ENDPOINT_ORIGIN ?? new URL(process.env.CGY_SPIKE_BASE_URL).origin.replace('//api-', '//endpoint-');

function workspace(name) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
const env = { ...process.env, CGY_BASE_URL: process.env.CGY_SPIKE_BASE_URL, CGY_STAGING_API_KEY: process.env.CGY_SPIKE_API_KEY, CGY_PROD_API_KEY: process.env.CGY_SPIKE_API_KEY };
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  if (r.stderr.trim()) console.log(`  cgy ${args.join(' ')}: ${r.stderr.trim().split('\n').filter((l) => /warning/i.test(l)).join(' | ')}`);
  return flatten(JSON.parse(r.stdout));
}
function files(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === '.git' || name === 'cognigy.yaml') continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(relative(dir, p), readFileSync(p, 'utf8'));
    }
  };
  walk(dir);
  return out;
}
async function copyLlms(from, to) {
  const g = await api.get('core', `/projects/${from}/graph`, { packages: false, dependencies: true });
  const ids = (g?.[from]?.resources ?? []).filter((r) => ['largeLanguageModel', 'connection'].includes(r.type)).map((r) => r._id ?? r.id);
  const pkg = await exportPackage(api, from, ids, { name: 'cgy-it-llm' });
  const id = await uploadPackage(api, to, zipFiles(pkg), 'cgy-it-llm.zip');
  try {
    const full = await importGraph(api, to, id);
    const locales = full.project.filter((r) => r.type === 'locale');
    await mergePackage(
      api,
      id,
      full.package.filter((r) => r.type !== 'locale').map((r) => ({ _id: r._id, identityConflictStrategy: 're-identify' })),
      full.package.filter((r) => r.type === 'locale').map((l) => ({ packageLocaleId: l._id, agentLocaleId: (locales[0] ?? {})._id })),
    );
  } finally {
    await deletePackageQuietly(api, id, {});
  }
}

const SAMPLE = fileURLToPath(new URL('../../examples/acme-support/', import.meta.url));
const projects = {};
try {
  for (const name of ['staging', 'prod']) {
    const create = () => api.post('core', '/projects', { name: `cgy-it-sample-${name}-${Date.now()}`, locale: 'en-US', color: 'grey' });
    projects[name] = (await create().catch(create))._id; // project creation fails now and then (500): retry once
    await copyLlms(B, projects[name]);
  }
  console.log(`staging ${projects.staging}, prod ${projects.prod}`);

  const ws = workspace('sample');
  for (const [path, text] of files(SAMPLE)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  // The sample's projects, by name, become these by id; dev is not used here.
  const yaml = readFileSync(join(SAMPLE, 'cognigy.yaml'), 'utf8')
    .replace('projectRef: Acme Support (staging)', `projectRef: "${projects.staging}"`)
    .replace('projectRef: Acme Support (prod)', `projectRef: "${projects.prod}"`);
  writeFileSync(join(ws, 'cognigy.yaml'), yaml);
  // B's connection is called differently (the folder follows the name); its name is not what this test checks.
  const conn = join(ws, 'connections/open-ai-presales/connection.yaml');
  mkdirSync(dirname(conn));
  writeFileSync(conn, readFileSync(join(ws, 'connections/openai/connection.yaml'), 'utf8').replace('name: OpenAI', 'name: Open AI Presales'));
  rmSync(join(ws, 'connections/openai'), { recursive: true });
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-q', '-m', 'sample'], { cwd: ws });

  const plan = cgy(ws, 'plan', '--env', 'staging');
  console.log(`plan staging: ${plan.creates.length} to create, ${plan.updates.length} to update`);
  const staging = cgy(ws, 'apply', '--env', 'staging', '--yes');
  assert.deepEqual([staging.remaining.creates.length, staging.remaining.updates.length, staging.remaining.deletes.length], [0, 0, 0], `staging verification: ${JSON.stringify(staging.remaining)}`);
  assert.deepEqual(staging.knowledge, [{ store: 'Acme FAQ', created: true, uploaded: ['Shipping and returns'], removed: [] }]);
  const tested = cgy(ws, 'test', '--env', 'staging');
  console.log(`test staging: ${tested.scenarios.map((s) => `${s.name} ${s.succeeded}/${s.runs.length}`).join(', ')}`);
  cgy(ws, 'release', '--env', 'staging', '--yes');

  const prod = cgy(ws, 'apply', '--env', 'prod', '--yes');
  assert.equal(prod.remaining.updates.length + prod.remaining.creates.length, 0, `prod verification: ${JSON.stringify(prod.remaining)}`);
  const staged = cgy(ws, 'release', '--env', 'prod', '--yes');
  assert.equal(staged.stage, 'candidate');
  const candidate = cgy(ws, 'test', '--env', 'prod', '--candidate');
  console.log(`test prod candidate: ${candidate.scenarios.map((s) => `${s.name} ${s.succeeded}/${s.runs.length}`).join(', ')}`);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
  cgy(ws, 'release', '--env', 'prod', '--promote', '--commit', head, '--yes');

  // The customers' endpoint answers from the FAQ that came from git.
  const item = ((await api.get('core', '/endpoints', { projectId: projects.prod })).items ?? []).find((e) => e.name === 'Acme Shop Support REST Endpoint');
  const { URLToken } = await api.get('core', `/endpoints/${item._id}`);
  const res = await fetch(`${endpointOrigin}/${URLToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'cgy-it', sessionId: `cgy-it-${Date.now()}`, text: 'Is shipping free for a 60 EUR order?', data: {} }) });
  const body = await res.json();
  const answer = String(body.text || (body.outputStack ?? []).map((o) => o.text).join(' '));
  console.log(`customer endpoint: ${answer}`);
  assert.match(answer, /free/i);
  assert.equal(tested.passed && candidate.passed, true, 'the sample scenarios pass');
  console.log('ok: the sample project through the pipeline');
} finally {
  for (const id of Object.values(projects)) {
    await api.delete('core', `/projects/${id}`).then(
      () => console.log(`deleted project ${id}`),
      (error) => console.log(`could not delete project ${id}: ${error.message}`),
    );
  }
}
