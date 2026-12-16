import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { checkModels, chunkModels, copyAction, differences, storeFiles, storeNamed } from '../src/project/knowledge-copy.js';
import { normalizePackage } from '../src/project/normalize.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage } from './fixtures/package.js';
import { runCli } from './helpers.js';

const store = (name: string, referenceId: string) => ({ _id: `${referenceId}`.padEnd(24, '0'), name, referenceId });
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

test('storeNamed: exactly one store with that name', () => {
  assert.equal(storeNamed([store('FAQ', 'a'), store('Docs', 'b')], 'FAQ', 'dev').referenceId, 'a');
  assert.equal(codeOf(() => storeNamed([], 'FAQ', 'dev')), 'knowledge.store_not_found');
  assert.equal(codeOf(() => storeNamed([store('FAQ', 'a'), store('FAQ', 'b')], 'FAQ', 'dev')), 'knowledge.store_ambiguous');
});

test('copyAction: create, replace the same store, or replace one made in the target', () => {
  const source = store('FAQ', 'ref-dev');
  assert.deepEqual(copyAction(source, [store('Other', 'x')], 'staging'), { kind: 'create' });
  assert.equal(copyAction(source, [store('FAQ', 'ref-dev')], 'staging').kind, 'replace');
  assert.equal(copyAction(source, [store('Old name', 'ref-dev')], 'staging').kind, 'replace', 'renamed in the target: the same store');
  const other = copyAction(source, [store('FAQ', 'ref-staging')], 'staging');
  assert.equal(other.kind, 'replace-other');
  assert.equal(codeOf(() => copyAction(source, [store('FAQ', 'a'), store('FAQ', 'b')], 'staging')), 'knowledge.store_ambiguous');
  assert.equal(codeOf(() => copyAction(source, [store('Old name', 'ref-dev'), store('FAQ', 'b')], 'staging')), 'knowledge.store_ambiguous');
});

test('storeFiles and chunkModels: only the store, its sources and chunks; the models their vectors come from', () => {
  const pkg = {
    'index.json': {},
    'knowledgeStore/1': {},
    'knowledgeSource/2': {},
    'knowledgeChunk/3': { embedding: { model: 'text-embedding-3-small', vector: [1] } },
    'knowledgeChunk/4': { embedding: { model: 'text-embedding-3-small', vector: [2] } },
    'vgProjectSpeechSettings/5': {},
  };
  assert.deepEqual(Object.keys(storeFiles(pkg)), ['index.json', 'knowledgeStore/1', 'knowledgeSource/2', 'knowledgeChunk/3', 'knowledgeChunk/4']);
  assert.deepEqual(chunkModels(pkg), ['text-embedding-3-small']);
});

test('checkModels: the target must search with the model the vectors were made with', () => {
  assert.doesNotThrow(() => checkModels(['text-embedding-3-small'], { modelType: 'text-embedding-3-small' }, 'staging'));
  assert.equal(codeOf(() => checkModels(['text-embedding-3-small'], undefined, 'staging')), 'knowledge.no_model');
  assert.equal(codeOf(() => checkModels(['text-embedding-3-small'], { modelType: 'text-embedding-3-large' }, 'staging')), 'knowledge.model_mismatch');
});

test('differences: sources by name, type and chunk count', () => {
  const a = [{ name: 'faq', type: 'manual', chunkCount: 3 }];
  assert.deepEqual(differences(a, a), []);
  assert.deepEqual(differences(a, [{ name: 'faq', type: 'manual', chunkCount: 2 }]), ['missing: faq (manual, 3 chunks)', 'unexpected: faq (manual, 2 chunks)']);
});

// --- refusals through the CLI ---------------------------------------------------------

const dev = new FakeCognigy();
const staging = new FakeCognigy();
before(async () => {
  await dev.start();
  await staging.start();
});
after(async () => {
  await dev.stop();
  await staging.stop();
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-kcopy-'));
  const environment = (name: string, url: string) => `  ${name}:\n    baseUrl: ${url}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_${name.toUpperCase()}_API_KEY}\n`;
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n${environment('dev', dev.baseUrl)}${environment('staging', staging.baseUrl)}`);
  return dir;
}
const env = { CGY_DEV_API_KEY: KEY, CGY_STAGING_API_KEY: KEY };

test('knowledge copy: the same environment twice is a usage error; a missing store an error', async () => {
  const dir = project();
  assert.equal((await runCli(['knowledge', 'copy', 'FAQ', '--from', 'dev', '--to', 'dev'], { cwd: dir, env })).exitCode, 2);
  dev.knowledgeStores = [store('Docs', 'x')];
  const r = await runCli(['--json', 'knowledge', 'copy', 'FAQ', '--from', 'dev', '--to', 'staging', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  const error = JSON.parse(r.stdout).error;
  assert.equal(error.code, 'knowledge.store_not_found');
  assert.deepEqual(error.details.stores, ['Docs']);
});

test('knowledge copy that fails after --yes reports the steps that went through', async () => {
  const dir = project();
  dev.knowledgeStores = [{ _id: 'a'.repeat(24), name: 'FAQ', referenceId: 'faq-dev' }];
  // A store of that name made in staging (another referenceId): the copy deletes it first.
  staging.knowledgeStores = [{ _id: 'b'.repeat(24), name: 'FAQ', referenceId: 'faq-staging' }];
  staging.state = normalizePackage(samplePackage()); // its LLM is the Knowledge Search model below
  staging.settings = { ...staging.settings, generativeAISettings: { enabled: true, useCasesSettings: { knowledgeSearch: { largeLanguageModelId: 'llm-ref' } } } };
  const copy = () => runCli(['--json', 'knowledge', 'copy', 'FAQ', '--from', 'dev', '--to', 'staging', '--yes'], { cwd: dir, env });

  // The package upload fails: the target's store is gone, nothing was imported.
  staging.packageUploadsFail = true;
  const failed = await copy();
  staging.packageUploadsFail = false;
  assert.equal(failed.exitCode, 1, failed.stdout + failed.stderr);
  const doc = JSON.parse(failed.stdout);
  assert.ok(doc.error, failed.stdout);
  assert.deepEqual(doc.result.done, { targetDeleted: true, imported: false });
  assert.equal(doc.result.copied, false);
  assert.deepEqual(staging.knowledgeStores, []);

  // Without the delete step: the import goes through, the check after it fails (this fake imports no store).
  const imported = JSON.parse((await copy()).stdout);
  assert.ok(imported.error, JSON.stringify(imported));
  assert.deepEqual(imported.result.done, { targetDeleted: false, imported: true });
});
