// Integration check: cgy knowledge copy (SPEC.md §13 Q7).
//
//   npm run build && node --env-file=.env test/integration/knowledge-copy.mjs
//
// Two new projects, "dev" and "staging", with the source project's LLM and
// connection (copied by package; B is only read), an embedding model and the
// Knowledge Search setting. dev gets a store with a manual and a URL source.
//
// 1. Without --yes: exit 2, staging unchanged.
// 2. Copy: staging gets the store, same sources and chunk counts.
// 3. A chunk added in dev, copy again: the store is replaced in place.
// 4. A store of that name made in staging: deleted, the copy keeps dev's referenceId.
// 5. staging searches with another embedding model: refused.
// Deletes both projects (also when a step fails).

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
const STORE = 'cgy-it-copy';
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });
const sleep = (ms) => delay(ms);

const projects = [];
const newProject = async (label) => {
  const create = () => api.post('core', '/projects', { name: `cgy-it-${label}-${Date.now()}`, locale: 'en-US', color: 'grey' });
  const p = await create().catch(create); // project creation fails now and then (500): retry once
  projects.push(p._id);
  return p._id;
};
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
async function useEmbedding(projectId, modelType) {
  const llms = (await api.get('core', '/largelanguagemodels', { projectId, limit: 50 })).items ?? [];
  const chat = llms.find((l) => !/embedding/.test(l.modelType));
  const embedding = llms.find((l) => l.modelType === modelType) ?? (await api.post('core', '/largelanguagemodels', { projectId, name: modelType, provider: chat.provider, modelType, connectionId: chat.connectionId }));
  await api.patch('core', `/projects/${projectId}/settings`, {
    generativeAISettings: { enabled: true, useCasesSettings: { knowledgeSearch: { largeLanguageModelId: embedding.referenceId, temperature: 0.7 } } },
  });
}
const storesOf = async (projectId) => (await api.get('core', '/knowledgestores', { projectId })).items ?? [];
const sourcesOf = async (storeId) => ((await api.get('core', `/knowledgestores/${storeId}/sources`, {})).items ?? []).map((s) => `${s.name}:${s.type}:${s.chunkCount}`).sort();

function workspace(dev, staging) {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-it-kcopy-'));
  const e = (name, id) => [`  ${name}:`, '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${id}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}'];
  writeFileSync(join(dir, 'cognigy.yaml'), ['version: 1', 'project: kcopy', 'environments:', ...e('dev', dev), ...e('staging', staging), ''].join('\n'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  let json = {};
  try {
    json = flatten(JSON.parse(r.stdout));
  } catch {
    // reported through `text`
  }
  return { ...json, status: r.status, text: `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}` };
}

try {
  const dev = await newProject('kc-dev');
  const staging = await newProject('kc-staging');
  await copyLlms(B, dev);
  await useEmbedding(dev, 'text-embedding-3-small');
  await copyLlms(dev, staging);
  await useEmbedding(staging, 'text-embedding-3-small');

  const store = await api.post('core', '/knowledgestores', { projectId: dev, name: STORE, description: 'cgy integration test', language: 'en-US' });
  const manual = await api.post('core', `/knowledgestores/${store._id}/sources`, { name: 'faq', type: 'manual', description: '' });
  const manualId = (manual.knowledgeSource ?? manual)._id;
  for (const [i, text] of ['Refunds take 5 days.', 'Returns are free within 30 days.'].entries()) {
    await api.post('core', `/knowledgestores/${store._id}/sources/${manualId}/chunks`, { text, data: {}, order: i });
  }
  await api.post('core', `/knowledgestores/${store._id}/sources`, { name: 'website', type: 'url', url: 'https://example.com/', description: '' });
  const statuses = async () => ((await api.get('core', `/knowledgestores/${store._id}/sources`, {})).items ?? []).map((s) => s.status);
  for (let i = 0; i < 90 && (await statuses()).some((s) => s !== 'ready'); i++) await sleep(2000);
  const devSources = await sourcesOf(store._id);
  console.log(`dev store: ${devSources.join(', ')}`);

  const ws = workspace(dev, staging);

  // 1. Without --yes.
  const dry = cgy(ws, 'knowledge', 'copy', STORE, '--from', 'dev', '--to', 'staging');
  assert.equal(dry.status, 2, dry.text);
  assert.equal(dry.error?.code, 'knowledge.not_confirmed', dry.text);
  assert.equal((await storesOf(staging)).length, 0, 'staging unchanged');
  console.log('without --yes: exit 2, nothing changed');

  // 2. Copy.
  const first = cgy(ws, 'knowledge', 'copy', STORE, '--from', 'dev', '--to', 'staging', '--yes');
  assert.equal(first.status, 0, first.text);
  assert.equal(first.action, 'create');
  const copied = (await storesOf(staging)).find((s) => s.name === STORE);
  assert.equal(copied.referenceId, store.referenceId, 'the copy keeps the referenceId');
  assert.deepEqual(await sourcesOf(copied._id), devSources);
  console.log(`copy: created in staging, ${devSources.length} sources, same chunk counts`);

  // 3. A chunk added in dev; copy again replaces in place.
  await api.post('core', `/knowledgestores/${store._id}/sources/${manualId}/chunks`, { text: 'Exchanges are always free.', data: {}, order: 2 });
  const second = cgy(ws, 'knowledge', 'copy', STORE, '--from', 'dev', '--to', 'staging', '--yes');
  assert.equal(second.status, 0, second.text);
  assert.equal(second.action, 'replace');
  assert.deepEqual(await sourcesOf((await storesOf(staging)).find((s) => s.name === STORE)._id), await sourcesOf(store._id));
  console.log('copy again: replaced in place, new chunk arrived');

  // 4. A store of that name made in staging.
  await api.delete('core', `/knowledgestores/${(await storesOf(staging)).find((s) => s.name === STORE)._id}`);
  const made = await api.post('core', '/knowledgestores', { projectId: staging, name: STORE, description: 'made in staging', language: 'en-US' });
  const third = cgy(ws, 'knowledge', 'copy', STORE, '--from', 'dev', '--to', 'staging', '--yes');
  assert.equal(third.status, 0, third.text);
  assert.equal(third.action, 'replace-other');
  const now = await storesOf(staging);
  assert.deepEqual(now.filter((s) => s.name === STORE).map((s) => s.referenceId), [store.referenceId], `one store, dev's referenceId (the one made in staging was ${made.referenceId})`);
  console.log('store made in staging: deleted, the copy keeps dev’s referenceId');

  // 5. Another embedding model in staging.
  await useEmbedding(staging, 'text-embedding-3-large');
  const mismatch = cgy(ws, 'knowledge', 'copy', STORE, '--from', 'dev', '--to', 'staging', '--yes');
  assert.equal(mismatch.status, 1, mismatch.text);
  assert.equal(mismatch.error?.code, 'knowledge.model_mismatch', mismatch.text);
  console.log('another embedding model in staging: refused');
  console.log('ok: cgy knowledge copy');
} finally {
  for (const id of projects) {
    await api.delete('core', `/projects/${id}`).then(
      () => console.log(`deleted project ${id}`),
      (error) => console.log(`could not delete project ${id}: ${error.message}`),
    );
  }
}
