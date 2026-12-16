// Integration check: `cgy plan` and `cgy build` against a real environment.
//
//   npm run build && node --env-file=.env test/integration/plan.mjs
//
// pull -> plan (no changes) -> local edit -> plan (exactly that update, exit 4) -> build.
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.CGY_SPIKE_BASE_URL || !process.env.CGY_SPIKE_API_KEY) {
  console.log('skipped: CGY_SPIKE_BASE_URL / CGY_SPIKE_API_KEY not set');
  process.exit(0);
}

const projectId = process.env.CGY_IT_PROJECT_ID;
if (!projectId) {
  console.log('skipped: CGY_IT_PROJECT_ID not set (the project to run against)');
  process.exit(0);
}
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'cgy-it-plan-'));
writeFileSync(
  join(dir, 'cognigy.yaml'),
  ['version: 1', 'project: integration', 'environments:', '  trial:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
const cgy = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: process.env, encoding: 'utf8' });

const pulled = cgy('--json', 'pull', '--force');
assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
console.log(`pulled ${JSON.parse(pulled.stdout).resources} resources`);

let t0 = Date.now();
const clean = cgy('--json', 'plan', '--detailed-exitcode');
assert.equal(clean.status, 0, clean.stdout + clean.stderr);
const p0 = JSON.parse(clean.stdout);
console.log(`plan right after pull (${Date.now() - t0} ms): ${p0.creates.length} create, ${p0.updates.length} update, ${p0.deletes.length} delete, ${p0.unchanged} unchanged`);
assert.equal(p0.creates.length + p0.updates.length + p0.deletes.length, 0);

appendFileSync(join(dir, 'skills', 'refunds', 'instructions.md'), '\n7. Offer a discount code for the next order.');
t0 = Date.now();
const changed = cgy('--json', 'plan', '--detailed-exitcode');
assert.equal(changed.status, 4, changed.stdout + changed.stderr);
const p1 = JSON.parse(changed.stdout);
console.log(`plan after a local edit (${Date.now() - t0} ms): exit ${changed.status}, updates ${JSON.stringify(p1.updates)}`);
assert.deepEqual(p1.updates, [{ resource: 'skills/refunds', files: [{ path: 'skills/refunds/instructions.md', change: 'changed' }] }]);

const md = cgy('plan', '--format', 'markdown');
console.log(`\n${md.stdout}`);

const built = cgy('--json', 'build', '--out', 'pkg.zip');
assert.equal(built.status, 0, built.stdout + built.stderr);
console.log(`build: ${JSON.parse(built.stdout).resources} resources, ${JSON.parse(built.stdout).bytes} bytes`);
