// Integration check: cgy release and cgy rollback with real answers (SPEC.md §7, M4).
//
//   npm run build && node --env-file=.env test/integration/release.mjs
//
// A new project with the source project's files (B is only read; its LLM and
// connection are copied by package, so the agent can answer). The agent is told
// to answer with one word, so the answer shows which version an endpoint serves.
//
// 1. Agent says ALPHA; apply; release: the endpoint answers ALPHA.
// 2. Agent says BRAVO; apply: the endpoint still answers ALPHA (it serves the release).
// 3. release: BRAVO. rollback: ALPHA. rollback --to <second commit>: BRAVO.
// Deletes the project (and with it its snapshots), also when a step fails.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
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

function workspace(name, projectId) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    ['version: 1', 'project: release', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}`);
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

let projectId;
try {
  const source = workspace('source', B);
  cgy(source, 'pull', '--force');

  const create = () => api.post('core', '/projects', { name: `cgy-it-release-${Date.now()}`, locale: 'en-US', color: 'grey' });
  projectId = (await create().catch(create))._id; // project creation fails now and then (500): retry once
  await copyLlms(B, projectId);
  console.log(`project ${projectId}`);

  const ws = workspace('release', projectId);
  for (const [path, text] of files(source)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  const instructions = [...files(ws).keys()].find((p) => /^agents\/[^/]+\/instructions(\.[^/]+)?\.md$/.test(p));
  const say = (word) => {
    writeFileSync(join(ws, instructions), `Whatever the user writes, reply with exactly one word and nothing else: ${word}\n`);
    execFileSync('git', ['add', '.'], { cwd: ws });
    execFileSync('git', ['commit', '-q', '-m', `say ${word}`], { cwd: ws });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
  };
  // No CGY_CONNECTION_* variables: the connection exists (copied with its key), and setting
  // them would make apply replace the working key (rotation).

  // The endpoint and how to ask it.
  const ask = async () => {
    const rest = ((await api.get('core', '/endpoints', { projectId })).items ?? []).find((e) => e.channel === 'rest');
    const { URLToken } = await api.get('core', `/endpoints/${rest._id}`);
    const res = await fetch(`${endpointOrigin}/${URLToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'cgy-it', sessionId: `cgy-it-${Date.now()}-${Math.random()}`, text: 'Hello, which word?', data: {} }) });
    const body = await res.json();
    const text = String(body.text || (body.outputStack ?? []).map((o) => o.text).join(' '));
    if (!text) console.log(`empty answer; response: ${JSON.stringify(body).slice(0, 600)}`);
    return text;
  };
  const expect = async (word, why) => {
    const answer = await ask();
    assert.ok(answer.toUpperCase().includes(word) && !answer.toUpperCase().includes(word === 'ALPHA' ? 'BRAVO' : 'ALPHA'), `${why}: expected ${word}, got "${answer}"`);
    console.log(`${why}: "${answer.trim()}"`);
  };

  // 1. ALPHA, released.
  const first = say('ALPHA');
  cgy(ws, 'apply', '--yes');
  await expect('ALPHA', 'applied ALPHA, the endpoint serves the live project');
  const r1 = cgy(ws, 'release', '--yes');
  assert.equal(r1.commit, first);
  await expect('ALPHA', `released ${first.slice(0, 7)} (${r1.snapshot.name})`);

  // 2. BRAVO applied but not released: the endpoint serves the release.
  const second = say('BRAVO');
  cgy(ws, 'apply', '--yes');
  await expect('ALPHA', 'applied BRAVO, not released: the endpoint still serves the release');

  // 3. Release, roll back, roll forward.
  const r2 = cgy(ws, 'release', '--yes');
  assert.equal(r2.commit, second);
  await expect('BRAVO', `released ${second.slice(0, 7)}`);
  const back = cgy(ws, 'rollback', '--yes');
  assert.equal(back.to.commit, first);
  await expect('ALPHA', 'rolled back');
  const forward = cgy(ws, 'rollback', '--to', second.slice(0, 10), '--yes');
  assert.equal(forward.to.commit, second);
  await expect('BRAVO', 'rolled forward with --to');
  console.log('ok: release and rollback switch what the endpoint serves');
} finally {
  if (projectId) {
    await api.delete('core', `/projects/${projectId}`).then(
      () => console.log(`deleted project ${projectId}`),
      (error) => console.log(`could not delete project ${projectId}: ${error.message}`),
    );
  }
}
