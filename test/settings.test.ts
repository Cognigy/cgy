import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { unzipSync } from 'fflate';
import { parse } from 'yaml';
import { normalizePackage } from '../src/project/normalize.js';
import { settingsDoc, settingsPatch } from '../src/project/settings.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage, sampleSettings } from './fixtures/package.js';
import { runCli } from './helpers.js';

test('settingsDoc and settingsPatch: only the managed settings', () => {
  const doc = settingsDoc(sampleSettings());
  assert.equal(doc.key, 'projectSettings@project');
  assert.deepEqual(Object.keys(doc.doc), ['generativeAISettings', 'knowledgeAISettings']);
  assert.deepEqual(Object.keys(settingsPatch({ ...doc.doc, $kind: 'projectSettings', timezone: 'x' })), ['generativeAISettings', 'knowledgeAISettings']);
  const withDerived = settingsDoc({ generativeAISettings: { enabled: true, useCasesSettings: { knowledgeSearch: { largeLanguageModelId: 'a' }, flowGeneration: { largeLanguageModelId: 'b' }, askAi: {} } } });
  assert.deepEqual(Object.keys((withDerived.doc.generativeAISettings as { useCasesSettings: object }).useCasesSettings), ['knowledgeSearch'], 'use cases PATCH refuses are left out');
});

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.settings = sampleSettings();
  fake.settingsPatches = 0;
  fake.merges = [];
});
const env = { CGY_DEV_API_KEY: KEY };

function git(dir: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
}
async function pulled(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-settings-'));
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.com');
  const r = await runCli(['pull'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'pulled');
  return dir;
}
const settingsFile = (dir: string) => join(dir, 'project/settings.yaml');

test('pull writes project/settings.yaml with the managed settings only; plan then shows nothing', async () => {
  const dir = await pulled();
  const file = parse(readFileSync(settingsFile(dir), 'utf8'));
  assert.equal(file.$kind, 'projectSettings');
  assert.deepEqual(Object.keys(file).sort(), ['$kind', 'generativeAISettings', 'knowledgeAISettings']);
  const plan = await runCli(['--json', 'plan', '--detailed-exitcode'], { cwd: dir, env });
  assert.equal(plan.exitCode, 0, plan.stdout);
});

test('apply sets changed settings through the API, after the imports; other settings stay', async () => {
  const dir = await pulled();
  const f = settingsFile(dir);
  writeFileSync(f, readFileSync(f, 'utf8').replace(/knowledgeSearch:\n(\s+)largeLanguageModelId: null/, 'knowledgeSearch:\n$1largeLanguageModelId: llm-ref'));
  git(dir, 'commit', '-qam', 'knowledge search model');

  const plan = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout);
  assert.deepEqual(plan.updates.map((u: { resource: string }) => u.resource), ['project/settings']);

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.settingsSet, true);
  assert.equal(out.imported, 0, 'settings are not imported by package');
  assert.equal(fake.settingsPatches, 1);
  const s = fake.settings as { timezone: string; generativeAISettings: { useCasesSettings: { knowledgeSearch: { largeLanguageModelId: string } } } };
  assert.equal(s.generativeAISettings.useCasesSettings.knowledgeSearch.largeLanguageModelId, 'llm-ref');
  assert.equal(s.timezone, 'Europe/Berlin', 'settings cgy does not manage are left alone');
  assert.deepEqual(out.remaining.updates, []);

  const again = JSON.parse((await runCli(['--json', 'apply', '--yes'], { cwd: dir, env })).stdout);
  assert.equal(again.settingsSet, false, 'unchanged settings are not set again');
  assert.equal(fake.settingsPatches, 1);
});

test('cgy build leaves project settings out of the package', async () => {
  const dir = await pulled();
  const r = await runCli(['--json', 'build', '--out', join(dir, 'p.zip')], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  const names = Object.keys(unzipSync(readFileSync(join(dir, 'p.zip'))));
  assert.ok(!names.some((n) => n.startsWith('projectSettings/')), names.join(', '));
});
