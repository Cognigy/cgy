// Integration check: the deploy record, the deployed commit kept in the environment (SPEC.md §9, R14).
//
//   npm run build && node --env-file=.env test/integration/deploy-record.mjs
//
// A new, empty project (nothing else is read or changed). It checks what the
// unit tests take from the API's description only:
//
// 1. apply creates a lexicon named `cgy deployed it` (a name with spaces)
//    whose description holds the commit, and the list returns both.
// 2. pull does not count that lexicon as "Not managed yet": the project graph
//    lists it as type `lexicon` with its name.
// 3. Without the deployed tag, plan checks drift against the recorded commit.
// 4. The next apply changes the same lexicon (PATCH), it does not add one.
// Deletes the project, also when a step fails.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from '../../dist/api/client.js';

/** The one JSON document of a run; an error's `result` (what a failed apply did) is read like a result, `error` kept. */
function flatten(doc) {
  return doc && doc.error && doc.result ? { ...doc.result, error: doc.error } : doc;
}

if (!process.env.CGY_SPIKE_BASE_URL || !process.env.CGY_SPIKE_API_KEY) {
  console.log('skipped: CGY_SPIKE_BASE_URL / CGY_SPIKE_API_KEY not set');
  process.exit(0);
}
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });

function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return flatten(JSON.parse(r.stdout));
}
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const records = async (projectId) => ((await api.get('core', '/lexicons', { projectId, limit: 100 })).items ?? []).filter((l) => l.name === 'cgy deployed it');

let projectId;
try {
  const create = () => api.post('core', '/projects', { name: `cgy-it-deploy-record-${Date.now()}`, locale: 'en-US', color: 'grey' });
  projectId = (await create().catch(create))._id; // project creation fails now and then (500): retry once
  console.log(`project ${projectId}`);

  const ws = mkdtempSync(join(tmpdir(), 'cgy-it-deploy-record-'));
  writeFileSync(
    join(ws, 'cognigy.yaml'),
    ['version: 1', 'project: deploy-record', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
  );
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'config', 'user.name', 'cgy-it');
  git(ws, 'config', 'user.email', 'cgy-it@example.com');
  cgy(ws, 'pull');
  git(ws, 'add', '.');
  git(ws, 'commit', '-q', '-m', 'first');
  const first = git(ws, 'rev-parse', 'HEAD');

  // 1. The record is written, also when there is nothing to apply.
  const applied = cgy(ws, 'apply', '--yes');
  assert.deepEqual(applied.deployRecord, { commit: first, written: true });
  let found = await records(projectId);
  assert.equal(found.length, 1, 'one lexicon named "cgy deployed it"');
  assert.match(found[0].description, new RegExp(`^cgy deploy: env=it commit=${first}\\.`), 'the list returns the description');
  console.log(`recorded ${first.slice(0, 7)}: "${found[0].description}"`);

  // 2. Not a resource of the project's.
  const pulled = cgy(ws, 'pull', '--dry-run');
  assert.equal(pulled.notManaged.lexicon, undefined, `the record is not counted as not managed: ${JSON.stringify(pulled.notManaged)}`);

  // 3. A clone without the tag has the same base.
  git(ws, 'tag', '-d', 'cgy/deployed/it');
  const plan = cgy(ws, 'plan');
  assert.deepEqual([plan.drift.checked, plan.drift.base?.commit, plan.drift.base?.source], [true, first, 'environment']);
  console.log('without the tag, plan checks drift against the recorded commit');

  // 4. The next deploy changes the record.
  git(ws, 'commit', '-q', '--allow-empty', '-m', 'second');
  const second = git(ws, 'rev-parse', 'HEAD');
  assert.deepEqual(cgy(ws, 'apply', '--yes').deployRecord, { commit: second, written: true });
  found = await records(projectId);
  assert.equal(found.length, 1, 'the same lexicon');
  assert.match(found[0].description, new RegExp(`commit=${second}\\.`));
  assert.equal(cgy(ws, 'status').deployed.commit, second);
  console.log('ok: the deploy record is written, read and changed');
} finally {
  if (projectId) {
    await api.delete('core', `/projects/${projectId}`).then(
      () => console.log(`deleted project ${projectId}`),
      (error) => console.log(`could not delete project ${projectId}: ${error.message}`),
    );
  }
}
