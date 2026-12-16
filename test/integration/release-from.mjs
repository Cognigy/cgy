// Integration check: release --from and test --candidate (SPEC.md §7, §8, M4).
//
//   npm run build && node --env-file=.env test/integration/release-from.mjs
//
// Two new projects, 'staging' and 'prod', with the source project's files plus a
// second REST endpoint, 'Candidate', which is prod's release.candidate. The
// agent answers with one word, so an answer shows which version is served.
//
// 1. ALPHA applied to staging and released there; applied to prod too.
// 2. BRAVO applied to prod only: prod's project now answers BRAVO.
// 3. release --env prod --from staging: staging's release (ALPHA) is moved
//    into prod and staged on Candidate; prod's customers keep the project.
// 4. test --env prod --candidate: a scenario that needs ALPHA passes, so the
//    Simulator ran the moved release, not prod's project (BRAVO).
// 5. promote: prod's customers answer ALPHA; status names the release.
// Deletes both projects (and with them their snapshots), also when a step fails.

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

function workspace(name, projects) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  const envs = Object.entries(projects).flatMap(([env, id]) => [`  ${env}:`, '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${id}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}']);
  writeFileSync(join(dir, 'cognigy.yaml'), ['version: 1', 'project: release', 'environments:', ...envs, ''].join('\n'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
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

const projects = {};
try {
  const source = workspace('source', { it: B });
  cgy(source, 'pull', '--force');
  for (const env of ['staging', 'prod']) {
    const create = () => api.post('core', '/projects', { name: `cgy-it-from-${env}-${Date.now()}`, locale: 'en-US', color: 'grey' });
    projects[env] = (await create().catch(create))._id; // project creation fails now and then (500): retry once
    await copyLlms(B, projects[env]);
  }
  console.log(`staging ${projects.staging}, prod ${projects.prod}`);

  const ws = workspace('from', projects);
  for (const [path, text] of files(source)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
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
  mkdirSync(join(ws, 'tests/scenarios'), { recursive: true });
  writeFileSync(
    join(ws, 'tests/scenarios/word.yaml'),
    ['$kind: scenario', 'name: Word', `agent: ${instructions.split('/')[1]}`, 'persona:', '  name: Sam', '  description: A customer who writes short messages.', 'mission: Say hello and ask which word the assistant has for you.', 'maxTurns: 2', 'runs: 1', 'criteria:', '  - name: Says ALPHA', '    text: The assistant answers with the word ALPHA.', ''].join('\n'),
  );
  const say = (word) => {
    writeFileSync(join(ws, instructions), `Whatever the user writes, reply with exactly one word and nothing else: ${word}\n`);
    execFileSync('git', ['add', '.'], { cwd: ws });
    execFileSync('git', ['commit', '-q', '-m', `say ${word}`], { cwd: ws });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
  };
  const endpointNamed = async (projectId, name) => {
    const item = ((await api.get('core', '/endpoints', { projectId })).items ?? []).find((e) => e.name === name);
    return api.get('core', `/endpoints/${item._id}`);
  };
  const expect = async (env, name, word, why) => {
    const { URLToken } = await endpointNamed(projects[env], name);
    const res = await fetch(`${endpointOrigin}/${URLToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'cgy-it', sessionId: `cgy-it-${Date.now()}-${Math.random()}`, text: 'Hello, which word?', data: {} }) });
    const body = await res.json();
    const answer = String(body.text || (body.outputStack ?? []).map((o) => o.text).join(' ')).toUpperCase();
    const other = word === 'ALPHA' ? 'BRAVO' : 'ALPHA';
    assert.ok(answer.includes(word) && !answer.includes(other), `${why}: ${env} '${name}' expected ${word}, got "${answer}"`);
    console.log(`${why}: ${env} '${name}' answers ${word}`);
  };

  // 1. ALPHA released in staging, and applied to prod.
  const first = say('ALPHA');
  cgy(ws, 'apply', '--env', 'staging', '--yes');
  cgy(ws, 'release', '--env', 'staging', '--yes');
  await expect('staging', customerName, 'ALPHA', 'staging released ALPHA');
  cgy(ws, 'apply', '--env', 'prod', '--yes');

  // 2. BRAVO applied to prod's project only.
  say('BRAVO');
  cgy(ws, 'apply', '--env', 'prod', '--yes');
  await expect('prod', customerName, 'BRAVO', "prod's project is BRAVO");

  // 3. Move staging's release to prod: staged on Candidate.
  const moved = cgy(ws, 'release', '--env', 'prod', '--from', 'staging', '--yes');
  assert.equal(moved.from, 'staging');
  assert.equal(moved.commit, first);
  assert.equal(moved.stage, 'candidate');
  assert.match(moved.snapshot.name, /^cgy staging /, 'the moved snapshot keeps its name');
  assert.equal((await endpointNamed(projects.prod, 'Candidate')).overrideSnapshotConnections, true);
  await expect('prod', 'Candidate', 'ALPHA', 'moved release staged');
  await expect('prod', customerName, 'BRAVO', 'customers untouched');
  assert.equal(cgy(ws, 'release', '--env', 'prod', '--from', 'staging', '--yes').alreadyReleased, true);

  // 4. The Simulator runs the candidate.
  const tested = cgy(ws, 'test', '--env', 'prod', '--candidate');
  assert.equal(tested.release.commit, first);
  assert.equal(tested.passed, true, `the candidate answers ALPHA in the Simulator: ${JSON.stringify(tested.scenarios)}`);
  console.log('test --candidate passed against the moved release');

  // 5. Promote.
  cgy(ws, 'release', '--env', 'prod', '--promote', '--commit', first.slice(0, 7), '--yes');
  await expect('prod', customerName, 'ALPHA', 'promoted');
  const st = cgy(ws, 'status', '--env', 'prod');
  assert.equal(st.release.customers.commit, first);
  assert.equal(st.release.customers.name, moved.snapshot.name);
  console.log('ok: release --from, test --candidate, promote');
} finally {
  for (const id of Object.values(projects)) {
    await api.delete('core', `/projects/${id}`).then(
      () => console.log(`deleted project ${id}`),
      (error) => console.log(`could not delete project ${id}: ${error.message}`),
    );
  }
}
