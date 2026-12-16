// Integration check: candidate endpoints and release --promote with real answers (SPEC.md §7, M4).
//
//   npm run build && node --env-file=.env test/integration/release-candidate.mjs
//
// A new project with the source project's files plus a second REST endpoint,
// 'Candidate', named in release.candidate. The agent answers with one word,
// so each answer shows which version an endpoint serves.
//
// 1. ALPHA applied, released (staged on Candidate), promoted: both answer ALPHA.
// 2. BRAVO applied and released: Candidate answers BRAVO, customers still ALPHA.
// 3. promote --commit <BRAVO>: customers BRAVO. rollback: customers ALPHA, Candidate BRAVO.
// Every switched endpoint uses the project's connections (overrideSnapshotConnections).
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

  const create = () => api.post('core', '/projects', { name: `cgy-it-candidate-${Date.now()}`, locale: 'en-US', color: 'grey' });
  projectId = (await create().catch(create))._id; // project creation fails now and then (500): retry once
  await copyLlms(B, projectId);
  console.log(`project ${projectId}`);

  const ws = workspace('candidate', projectId);
  for (const [path, text] of files(source)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  // A second REST endpoint, the candidate: a copy of the first under another name.
  const restFile = [...files(ws).keys()].find((p) => /^endpoints\/[^/]+\/endpoint\.yaml$/.test(p) && /channel: rest/.test(readFileSync(join(ws, p), 'utf8')));
  const restDir = dirname(restFile);
  const customerName = /^name: (.+)$/m.exec(readFileSync(join(ws, restFile), 'utf8'))[1].replace(/^["']|["']$/g, '');
  for (const name of readdirSync(join(ws, restDir))) {
    mkdirSync(join(ws, 'endpoints/candidate'), { recursive: true });
    const text = readFileSync(join(ws, restDir, name), 'utf8');
    writeFileSync(join(ws, 'endpoints/candidate', name), name === 'endpoint.yaml' ? text.replace(/^name: .+$/m, 'name: Candidate') : text);
  }
  const yaml = join(ws, 'cognigy.yaml');
  writeFileSync(yaml, `${readFileSync(yaml, 'utf8')}    release:\n      endpoints: ["${customerName}"]\n      candidate: [Candidate]\n`);
  const instructions = [...files(ws).keys()].find((p) => /^agents\/[^/]+\/instructions(\.[^/]+)?\.md$/.test(p));
  const say = (word) => {
    writeFileSync(join(ws, instructions), `Whatever the user writes, reply with exactly one word and nothing else: ${word}\n`);
    execFileSync('git', ['add', '.'], { cwd: ws });
    execFileSync('git', ['commit', '-q', '-m', `say ${word}`], { cwd: ws });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
  };

  const endpointNamed = async (name) => {
    const item = ((await api.get('core', '/endpoints', { projectId })).items ?? []).find((e) => e.name === name);
    return api.get('core', `/endpoints/${item._id}`);
  };
  const ask = async (name) => {
    const { URLToken } = await endpointNamed(name);
    const res = await fetch(`${endpointOrigin}/${URLToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'cgy-it', sessionId: `cgy-it-${Date.now()}-${Math.random()}`, text: 'Hello, which word?', data: {} }) });
    const body = await res.json();
    const text = String(body.text || (body.outputStack ?? []).map((o) => o.text).join(' '));
    if (!text) console.log(`empty answer; response: ${JSON.stringify(body).slice(0, 600)}`);
    return text;
  };
  const expect = async (name, word, why) => {
    const answer = (await ask(name)).toUpperCase();
    const other = word === 'ALPHA' ? 'BRAVO' : 'ALPHA';
    assert.ok(answer.includes(word) && !answer.includes(other), `${why}: '${name}' expected ${word}, got "${answer}"`);
    console.log(`${why}: '${name}' answers ${word}`);
  };

  // 1. ALPHA: staged, then promoted.
  const first = say('ALPHA');
  cgy(ws, 'apply', '--yes');
  const s1 = cgy(ws, 'release', '--yes');
  assert.equal(s1.stage, 'candidate');
  assert.deepEqual(s1.endpoints, ['Candidate']);
  await expect('Candidate', 'ALPHA', 'staged ALPHA');
  assert.equal((await endpointNamed('Candidate')).overrideSnapshotConnections, true);
  const p1 = cgy(ws, 'release', '--promote', '--commit', first.slice(0, 7), '--yes');
  assert.deepEqual(p1.endpoints, [customerName]);
  await expect(customerName, 'ALPHA', 'promoted ALPHA');

  // 2. BRAVO: staged only.
  const second = say('BRAVO');
  cgy(ws, 'apply', '--yes');
  cgy(ws, 'release', '--yes');
  await expect('Candidate', 'BRAVO', 'staged BRAVO');
  await expect(customerName, 'ALPHA', 'staged BRAVO, customers keep ALPHA');
  const st = cgy(ws, 'status');
  assert.equal(st.release.customers.commit, first);
  assert.equal(st.release.candidate.commit, second);

  // 3. Promote, roll back.
  cgy(ws, 'release', '--promote', '--commit', second.slice(0, 7), '--yes');
  await expect(customerName, 'BRAVO', 'promoted BRAVO');
  assert.equal((await endpointNamed(customerName)).overrideSnapshotConnections, true);
  const back = cgy(ws, 'rollback', '--yes');
  assert.equal(back.to.commit, first);
  await expect(customerName, 'ALPHA', 'rolled back');
  await expect('Candidate', 'BRAVO', 'rollback leaves the candidate');
  console.log('ok: candidate endpoints, promote and rollback');
} finally {
  if (projectId) {
    await api.delete('core', `/projects/${projectId}`).then(
      () => console.log(`deleted project ${projectId}`),
      (error) => console.log(`could not delete project ${projectId}: ${error.message}`),
    );
  }
}
