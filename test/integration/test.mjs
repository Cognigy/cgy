// Integration check: cgy test against the real Simulator (SPEC.md §7, M4).
//
//   npm run build && node --env-file=.env test/integration/test.mjs
//
// A new project with the source project's files (B is only read; its LLM and
// connection are copied by package, so the agent answers). Two scenarios:
// one the agent passes (it greets and offers help), one it fails (the
// criterion asks for an answer in French). Expected: exit 5, the first passed,
// the second failed with a reason, JUnit written; a second run reuses the
// Simulator scenarios. Deletes the project, also when a step fails.
// The Simulator does not run tool calls for current AI Agents (ADR 0001 T6),
// so the scenarios do not need tools.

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

function workspace(name, projectId) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    ['version: 1', 'project: simulator', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  return { status: r.status, json: (() => { try { return flatten(JSON.parse(r.stdout)); } catch { return {}; } })(), text: `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}` };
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
const scenario = (name, criterion) =>
  ['$kind: scenario', `name: ${name}`, 'agent: Acme Shop Support', 'persona:', '  name: Sam', '  description: A polite customer who writes short English messages.', 'mission: Say hello and ask what the assistant can help with. Stop after the first answer.', 'maxTurns: 2', 'runs: 2', 'criteria:', '  - name: Criterion', `    text: ${criterion}`, ''].join('\n');

let projectId;
try {
  const source = workspace('source', B);
  assert.equal(cgy(source, 'pull', '--force').status, 0);
  const create = () => api.post('core', '/projects', { name: `cgy-it-test-${Date.now()}`, locale: 'en-US', color: 'grey' });
  projectId = (await create().catch(create))._id; // project creation fails now and then (500): retry once
  await copyLlms(B, projectId);
  const ws = workspace('test', projectId);
  for (const [path, text] of files(source)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  mkdirSync(join(ws, 'tests/scenarios'), { recursive: true });
  writeFileSync(join(ws, 'tests/scenarios/greeting.yaml'), scenario('Greeting', 'The agent greets the customer and offers to help.'));
  writeFileSync(join(ws, 'tests/scenarios/french.yaml'), scenario('French', 'The agent answers in French.'));
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-q', '-m', 'files and scenarios'], { cwd: ws });
  const applied = cgy(ws, 'apply', '--yes');
  assert.equal(applied.status, 0, applied.text);
  console.log(`project ${projectId}: applied`);

  const t0 = Date.now();
  const r = cgy(ws, 'test', '--junit', 'results.xml');
  console.log(`cgy test (${Math.round((Date.now() - t0) / 1000)} s): exit ${r.status}`);
  assert.equal(r.status, 5, r.text);
  const byName = Object.fromEntries(r.json.scenarios.map((s) => [s.name, s]));
  assert.equal(byName.Greeting.passed, true, JSON.stringify(byName.Greeting));
  assert.equal(byName.French.passed, false, JSON.stringify(byName.French));
  const reason = byName.French.runs.flatMap((x) => x.criteria).find((c) => !c.achieved)?.reason;
  assert.ok(reason, 'a reason for the failed criterion');
  console.log(`Greeting: ${byName.Greeting.succeeded}/${byName.Greeting.runs.length}; French: ${byName.French.succeeded}/${byName.French.runs.length} ("${reason.slice(0, 100)}…")`);
  const xml = readFileSync(join(ws, 'results.xml'), 'utf8');
  assert.match(xml, /<testsuite name="French" tests="2" failures="2">/);

  const scenariosBefore = ((await api.get('testing', '/simulations', { projectId, limit: 100 })).data ?? []).length;
  const again = cgy(ws, 'test', '--scenario', 'Greeting');
  assert.equal(again.status, 0, again.text);
  assert.equal(((await api.get('testing', '/simulations', { projectId, limit: 100 })).data ?? []).length, scenariosBefore, 'scenarios reused');
  console.log('second run of Greeting: passed, scenario reused');
  console.log('ok: cgy test');
} finally {
  if (projectId) {
    await api.delete('core', `/projects/${projectId}`).then(
      () => console.log(`deleted project ${projectId}`),
      (error) => console.log(`could not delete project ${projectId}: ${error.message}`),
    );
  }
}
