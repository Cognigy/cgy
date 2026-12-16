// Integration check: `cgy apply` against a real environment (changes it!).
//
//   npm run build && node --env-file=.env test/integration/apply.mjs
//
// CHANGES the project in CGY_IT_PROJECT_ID. Pulls its
// current state, changes one value in a Code node, applies, checks through the
// project's REST endpoint that the new code runs, then reverts the change with
// a second apply. Ends with the project matching the files.
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from '../../dist/api/client.js';

if (!process.env.CGY_SPIKE_BASE_URL || !process.env.CGY_SPIKE_API_KEY) {
  console.log('skipped: CGY_SPIKE_BASE_URL / CGY_SPIKE_API_KEY not set');
  process.exit(0);
}

const projectId = process.env.CGY_IT_PROJECT_ID;
if (!projectId) {
  console.log('skipped: CGY_IT_PROJECT_ID not set (the project to run against)');
  process.exit(0);
}
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });
// The project's REST endpoint; its host is the API host with "endpoint-" for "api-" unless set.
const rest = (await api.get('core', '/endpoints', { projectId, limit: 50 })).items?.find((e) => e.channel === 'rest');
assert.ok(rest, `project ${projectId} needs a REST endpoint for its agent`);
const { URLToken } = await api.get('core', `/endpoints/${rest._id}`);
const endpointOrigin = process.env.CGY_IT_ENDPOINT_ORIGIN ?? new URL(process.env.CGY_SPIKE_BASE_URL).origin.replace('//api-', '//endpoint-');
const endpoint = `${endpointOrigin}/${URLToken}`;
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'cgy-it-apply-'));
writeFileSync(
  join(dir, 'cognigy.yaml'),
  ['version: 1', 'project: integration', 'environments:', '  trial:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
);
const git = (...a) => execFileSync('git', ['-c', 'user.name=cgy-it', '-c', 'user.email=cgy-it@example.com', ...a], { cwd: dir, stdio: 'pipe' }).toString();
const cgy = (...a) => spawnSync(process.execPath, [cli, ...a], { cwd: dir, env: process.env, encoding: 'utf8' });
const json = (r) => {
  assert.ok([0, 4].includes(r.status), r.stdout + r.stderr);
  return JSON.parse(r.stdout);
};
async function ask(text) {
  const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'cgy-it', sessionId: `cgy-it-${Date.now()}`, text, data: {} }) });
  const body = await res.json();
  return body.text || (body.outputStack ?? []).map((o) => o.text).join(' ');
}

git('init', '-q', '-b', 'main');
json(cgy('--json', 'pull', '--force'));
git('add', '.');
git('commit', '-q', '-m', 'current state of the environment');

// 1. A Code node change, to prove the platform compiles imported code.
const marker = `cgy-apply-${Date.now()}`;
const codeDir = join(dir, 'flows', 'lookup-order', 'code');
const codeFile = join(codeDir, readdirSync(codeDir)[0]);
const original = readFileSync(codeFile, 'utf8');
const changedCode = original.replace(/(status: ')[^']*(',\s*\n\s*deliveryDate: '2026-12-05')/, `$1${marker}$2`);
assert.notEqual(changedCode, original, 'code marker inserted');
writeFileSync(codeFile, changedCode);
git('add', '-A');
git('commit', '-q', '-m', 'change lookup code');

const plan = json(cgy('--json', 'plan'));
console.log('plan:', JSON.stringify({ creates: plan.creates.map((c) => c.resource), updates: plan.updates.map((u) => u.resource), deletes: plan.deletes.map((d) => d.resource) }));

const refused = cgy('apply');
assert.equal(refused.status, 2, 'apply without --yes changes nothing');

let t0 = Date.now();
const applied = cgy('--json', 'apply', '--yes');
assert.equal(applied.status, 0, applied.stdout + applied.stderr);
const r1 = JSON.parse(applied.stdout);
console.log(`apply (${Date.now() - t0} ms): imported ${r1.imported}, deleted ${JSON.stringify(r1.deleted)}, compiled ${r1.compiledCodeNodes}, kept credentials ${JSON.stringify(r1.credentialsKept)}, tag ${JSON.stringify(r1.deployedTag)}`);
console.log(`verify: remaining ${JSON.stringify({ c: r1.remaining.creates.length, u: r1.remaining.updates.length, d: r1.remaining.deletes.length })}`);

const answer = await ask('What is the status of order ACME-10002? Quote the status value exactly.');
console.log(`agent says: ${answer.replace(/\s+/g, ' ').slice(0, 160)}`);
assert.ok(answer.includes(marker), 'the changed Code node runs');

// 2. Revert the code change; the project ends up as it was.
writeFileSync(codeFile, original);
git('add', '-A');
git('commit', '-q', '-m', 'revert lookup code');
t0 = Date.now();
const reverted = cgy('--json', 'apply', '--yes');
assert.equal(reverted.status, 0, reverted.stdout + reverted.stderr);
const r2 = JSON.parse(reverted.stdout);
console.log(`second apply (${Date.now() - t0} ms): imported ${r2.imported}, compiled ${r2.compiledCodeNodes}, verified ${JSON.stringify(r2.remaining && { c: r2.remaining.creates.length, u: r2.remaining.updates.length, d: r2.remaining.deletes.length })}`);
const again = await ask('What is the status of order ACME-10002? Quote the status value exactly.');
assert.ok(!again.includes(marker), 'reverted code runs');
console.log(`agent says: ${again.replace(/\s+/g, ' ').slice(0, 160)}`);

const finalPlan = json(cgy('--json', 'plan', '--detailed-exitcode'));
assert.equal(finalPlan.creates.length + finalPlan.updates.length + finalPlan.deletes.length, 0);
console.log(`final plan: no changes; deployed tag at ${git('rev-parse', '--short', 'cgy/deployed/trial').trim()} = HEAD ${git('rev-parse', '--short', 'HEAD').trim()}`);
