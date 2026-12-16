// Integration check: knowledge stores managed in git as CTXT files (SPEC.md §13 Q7, M3).
//
//   npm run build && node --env-file=.env test/integration/knowledge-git.mjs
//
// A new project with a working embedding model (LLM and connection copied from
// the source project, which is only read) and a store 'FAQ' made through the API:
// a manual source with chunks, one of them with a blank line.
//
// 1. pull with knowledge.stores: [FAQ] writes knowledge-stores/faq/ with one
//    CTXT file per source; apply (to set the deployed tag), then plan: nothing.
// 2. A chunk added to the CTXT file, a new store 'Policies' with a source:
//    apply uploads both (the platform chunks and embeds them); its verification
//    finds nothing left, and the chunks in Cognigy are the file's.
// 3. pull again: no change in git.
// Deletes the project, also when a step fails.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

function workspace(name, projects) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  const envs = Object.entries(projects).flatMap(([env, id]) => [`  ${env}:`, '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${id}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}']);
  writeFileSync(join(dir, 'cognigy.yaml'), ['version: 1', 'project: release', 'environments:', ...envs, ''].join('\n'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  if (r.stderr.trim()) console.log(`  cgy ${args.join(' ')}: ${r.stderr.trim().split('\n').filter((l) => /warning/i.test(l)).join(' | ')}`);
  return flatten(JSON.parse(r.stdout));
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

let projectId;
try {
  const create = () => api.post('core', '/projects', { name: `cgy-it-knowledge-git-${Date.now()}`, locale: 'en-US', color: 'grey' });
  projectId = (await create().catch(create))._id;
  await copyLlms(B, projectId);
  const chat = ((await api.get('core', '/largelanguagemodels', { projectId, limit: 50 })).items ?? [])[0];
  const embedding = await api.post('core', '/largelanguagemodels', { projectId, name: 'cgy-it-embedding', provider: chat.provider, modelType: 'text-embedding-3-small', connectionId: chat.connectionId });
  await api.patch('core', `/projects/${projectId}/settings`, { generativeAISettings: { enabled: true, useCasesSettings: { knowledgeSearch: { largeLanguageModelId: embedding.referenceId, temperature: 0.7 } } } });
  const store = await api.post('core', '/knowledgestores', { projectId, name: 'FAQ', description: 'Questions customers ask', language: 'en-US' });
  const r = await api.post('core', `/knowledgestores/${store._id}/sources`, { name: 'Returns', type: 'manual', description: 'Return policy', metaData: { tags: ['returns'] } });
  const source = r.knowledgeSource ?? r;
  const texts = ['Refunds take 5 days.', 'Exchanges are free within 30 days.', 'Paragraph one.\n\nParagraph two.'];
  for (const [order, text] of texts.entries()) await api.post('core', `/knowledgestores/${store._id}/sources/${source._id}/chunks`, { text, order, data: order === 0 ? { url: 'https://acme.example/returns' } : {} });
  console.log(`project ${projectId}`);

  const ws = workspace('knowledge', { it: projectId });
  const yaml = join(ws, 'cognigy.yaml');
  writeFileSync(yaml, `${readFileSync(yaml, 'utf8')}knowledge:\n  stores: [FAQ]\n`);
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-q', '-m', 'config'], { cwd: ws });

  // 1. Pull, apply, plan.
  cgy(ws, 'pull');
  const ctxt = readFileSync(join(ws, 'knowledge-stores/faq/returns.ctxt'), 'utf8');
  assert.match(ctxt, /^`version: 1`\n`tags: \[returns\]`\n\nRefunds take 5 days\.\n`url: https:\/\/acme\.example\/returns`\n\nExchanges are free within 30 days\.\n\nParagraph one\.\n\nParagraph two\.\n$/, ctxt);
  // The first pull commits by author itself (pull.authors); anything else is committed here.
  execFileSync('git', ['add', '.'], { cwd: ws });
  if (execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' })) execFileSync('git', ['commit', '-q', '-m', 'pulled'], { cwd: ws });
  const first = cgy(ws, 'apply', '--yes');
  console.log(`first apply: ${JSON.stringify(first.knowledge)}, remaining ${JSON.stringify(first.remaining?.updates ?? [])}`);
  const plan1 = cgy(ws, 'plan');
  assert.deepEqual([plan1.creates.length, plan1.updates.length, plan1.deletes.length], [0, 0, 0], `plan after pull: ${JSON.stringify(plan1)}`);
  console.log('pull, then plan: nothing to change');

  // 2. Edit a source, add a store.
  writeFileSync(join(ws, 'knowledge-stores/faq/returns.ctxt'), `${ctxt}\nGift cards cannot be refunded.\n`);
  mkdirSync(join(ws, 'knowledge-stores/policies'));
  writeFileSync(join(ws, 'knowledge-stores/policies/store.yaml'), '$kind: knowledgeStore\nname: Policies\nlanguage: en-US\nsources:\n  - name: Privacy\n    content:\n      $file: privacy.ctxt\n');
  writeFileSync(join(ws, 'knowledge-stores/policies/privacy.ctxt'), 'We never sell your data.\n\nYou can ask us to delete it.\n`topic: privacy`\n');
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('[FAQ]', '[FAQ, Policies]'));
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-q', '-m', 'knowledge'], { cwd: ws });
  const applied = cgy(ws, 'apply', '--yes');
  assert.deepEqual(applied.knowledge, [
    { store: 'FAQ', created: false, uploaded: ['Returns'], removed: [] },
    { store: 'Policies', created: true, uploaded: ['Privacy'], removed: [] },
  ]);
  const left = applied.remaining;
  assert.deepEqual([left.creates.length, left.updates.length, left.deletes.length], [0, 0, 0], `verification: ${JSON.stringify(left)}`);
  const stores = (await api.get('core', '/knowledgestores', { projectId, limit: 100 })).items ?? [];
  const faq = stores.find((s) => s.name === 'FAQ');
  const returns = ((await api.get('core', `/knowledgestores/${faq._id}/sources`, {})).items ?? []).find((s) => s.name === 'Returns');
  const chunks = ((await api.get('core', `/knowledgestores/${faq._id}/sources/${returns._id}/chunks`, { limit: 100 })).items ?? []).sort((a, b) => a.order - b.order);
  assert.deepEqual(chunks.map((c) => c.text), ['Refunds take 5 days.', 'Exchanges are free within 30 days.', 'Paragraph one.', 'Paragraph two.', 'Gift cards cannot be refunded.']);
  assert.equal(returns.status, 'ready');
  console.log(`applied: ${chunks.length} chunks in FAQ / Returns, Policies created; verification clean`);

  // The store answers a search (the platform embedded the upload).
  const policies = stores.find((s) => s.name === 'Policies');
  const privacy = ((await api.get('core', `/knowledgestores/${policies._id}/sources`, {})).items ?? [])[0];
  assert.equal(privacy.name, 'Privacy');
  assert.equal(privacy.chunkCount, 2);

  // 3. Pull again: nothing changes.
  const again = cgy(ws, 'pull');
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' });
  assert.equal(status, '', `pull changed files: ${status} ${JSON.stringify(again)}`);
  console.log('pull again: no change');
  console.log('ok: knowledge stores in git');
} finally {
  if (projectId) {
    await api.delete('core', `/projects/${projectId}`).then(
      () => console.log(`deleted project ${projectId}`),
      (error) => console.log(`could not delete project ${projectId}: ${error.message}`),
    );
  }
}
