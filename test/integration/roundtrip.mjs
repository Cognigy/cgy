// Integration check: round trip into a new, empty project (SPEC.md §11, M2).
//
//   npm run build && node --env-file=.env test/integration/roundtrip.mjs
//
// 1. Pulls the source project (CGY_IT_SOURCE_PROJECT_ID; read only) into files, and adds an
//    MCP server to them with `cgy add mcp-server` (B has none).
// 2. Creates a new, empty project and applies the files to it.
// 3. Pulls the new project: the files must be identical, and plan shows nothing;
//    a three-way pull in the deployed workspace has nothing to merge.
// 4. Per resource type (agent, skill, tool, MCP server, persona, flow, connection, LLM,
//    endpoint): deletes one in the new project; plan reports it as drift, apply refuses
//    to undo it (exit 3), apply --discard-drift restores it with no difference.
//    Then a three-way pull merges an edit in git with a skill deleted in Cognigy.
// 5. Deletes the new project again (also when a step fails).
//
// Connection credentials cannot be read from the platform, so the new project
// gets placeholder values: its LLM does not answer, which this test does not need.
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from '../../dist/api/client.js';
import { projectInventory } from '../../dist/api/packages.js';
import { deleteEndpoint, readEndpoints } from '../../dist/api/endpoints.js';
import { deleteResource } from '../../dist/api/resources.js';

/** The one JSON document of a run; an error's `result` (what a failed apply did) is read like a result, `error` kept. */
function flatten(doc) {
  return doc && doc.error && doc.result ? { ...doc.result, error: doc.error } : doc;
}

if (!process.env.CGY_SPIKE_BASE_URL || !process.env.CGY_SPIKE_API_KEY) {
  console.log('skipped: CGY_SPIKE_BASE_URL / CGY_SPIKE_API_KEY not set');
  process.exit(0);
}

const sourceId = process.env.CGY_IT_SOURCE_PROJECT_ID;
if (!sourceId) {
  console.log('skipped: CGY_IT_SOURCE_PROJECT_ID not set (a project to copy from; it is only read)');
  process.exit(0);
}
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });

function workspace(name, projectId) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    ['version: 1', 'project: roundtrip', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  // Three-way pull commits its merge.
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function cgy(dir, env, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout);
}
/** Like cgy(), but returns the JSON even when the command fails (apply exits 1 when not converged). */
function cgyRaw(dir, env, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
  let json = {};
  try {
    // One document: a failed apply carries what it did under `result`; read it like a result, with the error.
    json = flatten(JSON.parse(r.stdout));
  } catch {
    // not JSON: reported through `text`
  }
  return { ...json, ok: r.status === 0, text: `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}` };
}
/** Prints how the environment differs from the files, for the resources that did not converge. */
function showDiff(filesDir, projectId, remaining) {
  const back = workspace('diff', projectId);
  cgy(back, {}, 'pull', '--force');
  for (const c of [...remaining.creates, ...remaining.updates, ...remaining.deletes]) {
    const d = spawnSync('diff', ['-ru', join(filesDir, c.resource), join(back, c.resource)], { encoding: 'utf8' });
    console.log(`--- ${c.resource}: files (-) vs environment (+)\n${d.stdout || d.stderr}`);
  }
}
/** Project files (everything but cognigy.yaml and git), path → text. */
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
function assertSameFiles(a, b, what) {
  const fa = files(a);
  const fb = files(b);
  const missing = [...fa.keys()].filter((p) => !fb.has(p));
  const extra = [...fb.keys()].filter((p) => !fa.has(p));
  const changed = [...fa.keys()].filter((p) => fb.has(p) && fa.get(p) !== fb.get(p));
  assert.deepEqual({ missing, extra, changed }, { missing: [], extra: [], changed: [] }, what);
  return fa.size;
}
const noChanges = (plan) => plan.creates.length + plan.updates.length + plan.deletes.length === 0;
const summary = (plan) => JSON.stringify({ creates: plan.creates.map((c) => c.resource), updates: plan.updates.map((u) => u.resource), deletes: plan.deletes.map((d) => d.resource) });

// 1. Source files.
const source = workspace('source', sourceId);
let t0 = Date.now();
cgy(source, {}, 'pull', '--force');
// Project B has no MCP server: add one to the files (B itself is not changed).
cgy(source, {}, 'add', 'mcp-server', 'cgy-it-mcp', '--url', 'https://example.com/mcp', '--header', 'X-Purpose:cgy round trip');
const fileCount = files(source).size;
console.log(`pulled source ${sourceId}: ${fileCount} files (${Date.now() - t0} ms)`);

// Placeholder credentials for every connection variable in the files.
const credentials = {};
for (const [path, text] of files(source)) {
  if (!path.startsWith('connections/')) continue;
  for (const m of text.matchAll(/\$\{env:(CGY_CONNECTION_[A-Z0-9_]+)\}/g)) credentials[m[1]] = 'cgy-roundtrip-placeholder';
}

// 2. A new, empty project.
const created = await api.post('core', '/projects', { name: `cgy-it-roundtrip-${Date.now()}`, locale: 'en-US', color: 'grey' });
const targetId = created._id;
console.log(`created project ${targetId}`);
try {
  const target = workspace('target', targetId);
  for (const [path, text] of files(source)) {
    const p = join(target, path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  execFileSync('git', ['-c', 'user.name=cgy-it', '-c', 'user.email=cgy-it@example.com', 'add', '.'], { cwd: target });
  execFileSync('git', ['-c', 'user.name=cgy-it', '-c', 'user.email=cgy-it@example.com', 'commit', '-q', '-m', 'source files'], { cwd: target });

  const first = cgy(target, {}, 'plan');
  console.log(`plan into the empty project: ${first.creates.length} to create, ${first.updates.length} to update, ${first.deletes.length} to delete`);
  t0 = Date.now();
  const applied = cgyRaw(target, credentials, 'apply', '--yes');
  if (applied.remaining && !noChanges(applied.remaining)) showDiff(source, targetId, applied.remaining);
  assert.ok(applied.ok, applied.text);
  console.log(`apply (${Date.now() - t0} ms): imported ${applied.imported}, compiled ${applied.compiledCodeNodes}, credentials set ${JSON.stringify(applied.credentialsSet)}`);
  assert.ok(noChanges(applied.remaining), `verified after apply: ${summary(applied.remaining)}`);

  // 3. Pull the new project: the same files.
  const back = workspace('back', targetId);
  cgy(back, {}, 'pull', '--force');
  const n = assertSameFiles(source, back, 'files pulled from the new project equal the source files');
  console.log(`round trip: ${n} files identical`);

  // Three-way pull right after the deploy: the environment equals the deployed commit.
  const merged = cgy(target, {}, 'pull');
  assert.equal(merged.mode, 'merge', 'with a deployed tag, pull merges');
  assert.equal(merged.merge.commit, undefined, `pull right after apply has nothing to merge: ${JSON.stringify(merged)}`);
  console.log('three-way pull after apply: nothing to merge');

  // 4. Delete one resource per type in the new project; apply restores it.
  const inventory = await projectInventory(api, targetId);
  for (const type of ['aiAgentV2', 'aiAgentV2Skill', 'aiAgentV2Tool', 'aiAgentV2McpServer', 'aiAgentV2Persona', 'flow', 'connection', 'largeLanguageModel']) {
    const victim = inventory.managed.find((r) => r.type === type);
    if (!victim) {
      console.log(`${type}: none in the project, skipped`);
      continue;
    }
    try {
      await deleteResource(api, targetId, type, victim._id);
    } catch (error) {
      console.log(`${type} '${victim.name}': the platform refuses to delete it (${error.message.slice(0, 120)}), skipped`);
      continue;
    }
    const drift = cgy(target, {}, 'plan');
    assert.ok(!noChanges(drift), `deleting ${type} '${victim.name}' shows in the plan`);
    assert.ok(
      drift.drift.checked && drift.drift.resources.some((r) => r.change === 'deleted' && r.overwritten),
      `deleting ${type} '${victim.name}' shows as drift: ${JSON.stringify(drift.drift)}`,
    );
    const refused = spawnSync(process.execPath, [cli, '--json', 'apply', '--yes'], { cwd: target, env: { ...process.env, ...credentials }, encoding: 'utf8' });
    assert.ok(refused.status === 3 && refused.stdout.includes('apply.drift'), `apply refuses to undo the deletion without --discard-drift: ${refused.stdout}${refused.stderr}`);
    t0 = Date.now();
    const restored = cgy(target, credentials, 'apply', '--yes', '--discard-drift');
    assert.ok(noChanges(restored.remaining), `${type} restored: ${summary(restored.remaining)}`);
    console.log(`${type} '${victim.name}': deleted remotely, plan ${summary(drift)}, apply restored it (${Date.now() - t0} ms)`);
  }
  // Endpoints are matched by name and restored through the API.
  const endpoint = (await readEndpoints(api, targetId))[0];
  if (endpoint) {
    await deleteEndpoint(api, String(endpoint._id));
    t0 = Date.now();
    const restored = cgy(target, credentials, 'apply', '--yes', '--discard-drift');
    assert.ok(noChanges(restored.remaining), `endpoint restored: ${summary(restored.remaining)}`);
    console.log(`endpoint '${endpoint.name}': deleted remotely, apply restored it (${Date.now() - t0} ms)`);
  }
  const again = workspace('again', targetId);
  cgy(again, {}, 'pull', '--force');
  assertSameFiles(source, again, 'after the deletes and applies, the files are still identical');

  // Three-way pull with changes on both sides: an edit in git, a skill deleted in Cognigy.
  const agentFile = [...files(target).keys()].find((p) => /^agents\/[^/]+\/instructions(\.[^/]+)?\.md$/.test(p));
  const skill = (await projectInventory(api, targetId)).managed.find((r) => r.type === 'aiAgentV2Skill');
  if (agentFile && skill) {
    writeFileSync(join(target, agentFile), `${readFileSync(join(target, agentFile), 'utf8')}\nEdited in git by the round trip.\n`);
    execFileSync('git', ['commit', '-qam', 'edit the agent'], { cwd: target });
    await deleteResource(api, targetId, 'aiAgentV2Skill', skill._id);
    const pulled = cgy(target, {}, 'pull');
    assert.ok(pulled.merge?.commit, `pull merged the change in Cognigy: ${JSON.stringify(pulled)}`);
    assert.ok(readFileSync(join(target, agentFile), 'utf8').includes('Edited in git by the round trip.'), 'the edit in git survives');
    assert.ok(pulled.deleted.some((p) => p.startsWith('skills/')), `the skill deleted in Cognigy is deleted in the files: ${JSON.stringify(pulled.deleted)}`);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: target, encoding: 'utf8' }), '', 'the merge is committed');
    console.log(`three-way pull: kept the edit to ${agentFile}, removed ${pulled.deleted.filter((p) => p.startsWith('skills/')).length} skill files deleted in Cognigy`);
  }
  console.log('ok: round trip into an empty project with no diff, and every deleted resource restored');
} finally {
  await api.delete('core', `/projects/${targetId}`).then(
    () => console.log(`deleted project ${targetId}`),
    (error) => console.log(`could not delete project ${targetId}: ${error.message}`),
  );
}
