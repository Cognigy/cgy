// Integration check: `cgy status` against a real Cognigy environment.
//
//   npm run build && node --env-file=.env test/integration/status.mjs
//
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY (and
// CGY_IT_PROJECT_ID). The key only reaches the CLI through its environment;
// it is never written to disk or printed.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
const dir = mkdtempSync(join(tmpdir(), 'cgy-it-'));
writeFileSync(
  join(dir, 'cognigy.yaml'),
  [
    'version: 1',
    'project: integration',
    'environments:',
    '  trial:',
    '    baseUrl: ${env:CGY_SPIKE_BASE_URL}',
    `    projectRef: "${projectId}"`,
    '    apiKey: ${env:CGY_SPIKE_API_KEY}',
    '',
  ].join('\n'),
);

const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: process.env, encoding: 'utf8' });

const ok = run('--json', 'status');
assert.equal(ok.status, 0, ok.stdout + ok.stderr);
const status = JSON.parse(ok.stdout);
assert.equal(status.project.id, projectId);
console.log(`ok: status reached project '${status.project.name}' on ${new URL(status.baseUrl).hostname}; Agents API ${status.agentsApi}`);

const bad = spawnSync(process.execPath, [cli, '--json', 'status'], { cwd: dir, env: { ...process.env, CGY_SPIKE_API_KEY: 'invalid' }, encoding: 'utf8' });
assert.equal(bad.status, 1);
const err = JSON.parse(bad.stdout).error;
console.log(`ok: invalid key -> exit 1, ${err.code}: ${err.message}`);
assert.ok(!bad.stdout.includes(process.env.CGY_SPIKE_API_KEY) && !ok.stdout.includes(process.env.CGY_SPIKE_API_KEY), 'API key leaked into output');
console.log('ok: API key never appears in output');
