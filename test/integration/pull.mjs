// Integration check: `cgy pull` against a real environment, twice.
// The second pull must change nothing (SPEC.md R4).
//
//   npm run build && node --env-file=.env test/integration/pull.mjs [--keep]
//
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
const dir = mkdtempSync(join(tmpdir(), 'cgy-it-pull-'));
writeFileSync(
  join(dir, 'cognigy.yaml'),
  ['version: 1', 'project: integration', 'environments:', '  trial:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
);
const git = (...args) => execFileSync('git', ['-c', 'user.name=cgy-it', '-c', 'user.email=cgy-it@example.com', ...args], { cwd: dir, stdio: 'pipe' }).toString();
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-q', '-m', 'init');

const pull = (...extra) => {
  const r = spawnSync(process.execPath, [cli, '--json', 'pull', ...extra], { cwd: dir, env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
};

const t0 = Date.now();
const first = pull();
console.log(`first pull (${Date.now() - t0} ms): ${first.resources} resources, ${first.added.length} files added`);
console.log('not managed yet:', JSON.stringify(first.notManaged));
assert.ok(first.added.length > 0);

// With a git identity, the first pull commits itself (by author); without one it only writes the files.
if (first.mode === 'commit') {
  assert.equal(git('status', '--porcelain'), '', 'the first pull committed everything');
  console.log(`first pull committed by: ${(first.authors ?? []).map((a) => `${a.userId ? 'a Cognigy user' : a.name} (${a.files.length})`).join(', ') || 'whoever ran cgy'}`);
} else {
  git('add', '.');
  git('commit', '-q', '-m', 'first pull');
}

const second = pull();
console.log(`second pull: ${second.added.length} added, ${second.changed.length} changed, ${second.deleted.length} removed, ${second.unchanged} unchanged`);
assert.equal(second.added.length + second.changed.length + second.deleted.length, 0, 'second pull must change nothing');
assert.equal(git('status', '--porcelain'), '');

console.log('\nfiles:');
for (const f of git('ls-files').trim().split('\n')) console.log(`  ${f}`);

for (const f of git('ls-files').trim().split('\n').filter((f) => /agents\/.*agent\.yaml$|connections\/.*\.yaml$/.test(f))) {
  console.log(`\n--- ${f}\n${readFileSync(join(dir, f), 'utf8')}`);
}

const all = git('ls-files').trim().split('\n').map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
assert.ok(!all.includes(process.env.CGY_SPIKE_API_KEY), 'API key leaked into files');
assert.ok(!/[0-9a-f]{24}/.test(all.replace(projectId, '')), 'a 24-hex internal id leaked into files');
console.log('\nok: no API key and no internal ids in the files');
if (process.argv.includes('--keep')) console.log(`kept: ${dir}`);
