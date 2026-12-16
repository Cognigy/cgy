// Integration check: agents refer to knowledge stores by name (SPEC.md §13 Q7).
//
//   npm run build && node --env-file=.env test/integration/knowledge.mjs
//
// 1. Pulls the source project (CGY_IT_SOURCE_PROJECT_ID, read only) into files.
// 2. Creates two projects, "dev" (P1) and "staging" (P2), each with B's LLM and
//    connection (copied by package, so the credentials work), an embedding
//    model and the Knowledge Search setting. P1 gets a store 'cgy-it-faq'.
// 3. The agent in the files searches `knowledgeStore:cgy-it-faq`; apply to P1.
// 4. Pull P1 into new files: the agent file is identical (store by name).
// 5. Apply to P2, which has no such store: exit 1, nothing changed.
// 6. Create the store in P2 and apply: P2's agent uses P2's store referenceId.
// 7. Deletes both projects (also when a step fails).
//
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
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
const STORE = 'cgy-it-faq';
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });

function workspace(name, projectId) {
  const dir = mkdtempSync(join(tmpdir(), `cgy-it-${name}-`));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    ['version: 1', 'project: knowledge', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function run(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  let json = {};
  try {
    json = flatten(JSON.parse(r.stdout));
  } catch {
    // reported through `text`
  }
  return { ...json, status: r.status, text: `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}` };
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
function copyFiles(from, to) {
  for (const [path, text] of files(from)) {
    mkdirSync(dirname(join(to, path)), { recursive: true });
    writeFileSync(join(to, path), text);
  }
  execFileSync('git', ['add', '.'], { cwd: to });
  execFileSync('git', ['commit', '-q', '-m', 'files'], { cwd: to });
}

/** Copies a project's LLMs and connections into another (same installation: the credentials work). */
async function copyLlms(from, projectId) {
  const g = await api.get('core', `/projects/${from}/graph`, { packages: false, dependencies: true });
  const ids = (g?.[from]?.resources ?? []).filter((r) => ['largeLanguageModel', 'connection'].includes(r.type)).map((r) => r._id ?? r.id);
  const pkg = await exportPackage(api, from, ids, { name: 'cgy-it-llm' });
  const id = await uploadPackage(api, projectId, zipFiles(pkg), 'cgy-it-llm.zip');
  try {
    const full = await importGraph(api, projectId, id);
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
/** An embedding model (created in dev, copied to staging) and the Knowledge Search setting. */
async function knowledgeSearch(projectId, create) {
  const llms = (await api.get('core', '/largelanguagemodels', { projectId, limit: 50 })).items ?? [];
  const chat = llms.find((l) => !/embedding/.test(l.modelType));
  const embedding = create
    ? await api.post('core', '/largelanguagemodels', { projectId, name: 'cgy-it-embedding', provider: chat.provider, modelType: 'text-embedding-3-small', connectionId: chat.connectionId })
    : llms.find((l) => /embedding/.test(l.modelType));
  await api.patch('core', `/projects/${projectId}/settings`, {
    generativeAISettings: { enabled: true, useCasesSettings: { knowledgeSearch: { largeLanguageModelId: embedding.referenceId, temperature: 0.7 } } },
  });
}
const createStore = (projectId) => api.post('core', '/knowledgestores', { projectId, name: STORE, description: 'cgy integration test', language: 'en-US' });

const projects = [];
const newProject = async (label) => {
  const create = () => api.post('core', '/projects', { name: `cgy-it-${label}-${Date.now()}`, locale: 'en-US', color: 'grey' });
  const p = await create().catch(create); // project creation fails now and then (500): retry once
  projects.push(p._id);
  return p._id;
};

try {
  // 1. B's files.
  const source = workspace('source', B);
  const pulled = run(source, 'pull', '--force');
  assert.equal(pulled.status, 0, pulled.text);

  // 2. dev and staging.
  const dev = await newProject('kn-dev');
  const staging = await newProject('kn-staging');
  await copyLlms(B, dev);
  await knowledgeSearch(dev, true);
  // staging gets dev's LLMs (with the embedding model), so their referenceIds match the files.
  await copyLlms(dev, staging);
  await knowledgeSearch(staging, false);
  const devStore = await createStore(dev);
  console.log(`projects: dev ${dev} (store ${devStore.referenceId}), staging ${staging}`);

  // 3. The agent searches the store, by name, in the files.
  // dev's files: its LLMs (with the embedding model) from dev, everything else from B.
  const ws = workspace('dev', dev);
  assert.equal(run(ws, 'pull', '--force').status, 0);
  copyFiles(source, ws);
  const agentPath = [...files(ws).keys()].find((p) => /^agents\/[^/]+\/agent\.yaml$/.test(p));
  const agent = parse(readFileSync(join(ws, agentPath), 'utf8'));
  for (const l of agent.localizedData) {
    l.knowledge = { ...l.knowledge, ragType: 'cognigy', ragMode: 'agent', onSearchFailure: 'answerAnyway', cognigyParameters: { stores: [`knowledgeStore:${STORE}`], topK: 5 } };
  }
  writeFileSync(join(ws, agentPath), stringify(agent, { lineWidth: 0 }));
  execFileSync('git', ['commit', '-qam', 'agent searches the FAQ'], { cwd: ws });
  const applied = run(ws, 'apply', '--yes');
  if (applied.status !== 0 && applied.remaining) {
    const back = workspace('diff', dev);
    run(back, 'pull', '--force');
    console.log(spawnSync('diff', ['-u', join(ws, agentPath), join(back, agentPath)], { encoding: 'utf8' }).stdout);
  }
  assert.equal(applied.status, 0, applied.text);
  console.log(`apply to dev: imported ${applied.imported}; verified`);

  // 4. Pull dev into new files: the same agent file.
  const back = workspace('back', dev);
  assert.equal(run(back, 'pull', '--force').status, 0);
  const devAgent = readFileSync(join(back, agentPath), 'utf8');
  assert.deepEqual(parse(devAgent), parse(readFileSync(join(ws, agentPath), 'utf8')), 'pulled agent equals the applied one (key order aside)');
  assert.ok(devAgent.includes(`knowledgeStore:${STORE}`) && !devAgent.includes(devStore.referenceId), 'the store by name, not by referenceId');
  const plan = run(ws, 'plan', '--detailed-exitcode');
  assert.equal(plan.status, 0, `plan against dev shows no changes: ${plan.text}`);
  console.log('pull from dev: same agent, store by name; plan shows no changes');

  // 5. staging has no store of that name: nothing changes.
  const wsStaging = workspace('staging', staging);
  copyFiles(ws, wsStaging);
  const refused = run(wsStaging, 'apply', '--yes');
  assert.equal(refused.status, 1, refused.text);
  assert.equal(refused.error?.code, 'apply.knowledge_store', refused.text);
  const agentsBefore = (await api.get('agents', '/agents', { projectId: staging })).items ?? (await api.get('agents', '/agents', { projectId: staging })).data ?? [];
  assert.equal(agentsBefore.length, 0, 'nothing imported into staging');
  console.log(`apply to staging without the store: refused (${refused.error.code})`);

  // 6. With the store, staging's agent uses staging's store.
  const stagingStore = await createStore(staging);
  const ok = run(wsStaging, 'apply', '--yes');
  assert.equal(ok.status, 0, ok.text);
  const exported = await exportPackage(
    api,
    staging,
    ((await api.get('core', `/projects/${staging}/graph`, { packages: false, dependencies: true }))?.[staging]?.resources ?? []).filter((r) => r.type === 'aiAgentV2').map((r) => r._id ?? r.id),
    { name: 'cgy-it-check' },
  );
  // The agent that uses the store (the source project may have others).
  const agentName = parse(readFileSync(join(wsStaging, agentPath), 'utf8')).localizedData[0].name;
  const raw = Object.entries(exported).find(([p, d]) => p.startsWith('aiAgentV2/') && d.localizedData?.[0]?.name === agentName)?.[1];
  const stores = raw.localizedData.map((l) => l.knowledge?.cognigyParameters?.stores);
  assert.deepEqual(stores, raw.localizedData.map(() => [stagingStore.referenceId]), `staging's agent uses staging's store: ${JSON.stringify(stores)}`);
  assert.notEqual(stagingStore.referenceId, devStore.referenceId);
  console.log(`apply to staging with the store: agent uses ${stagingStore.referenceId} (dev: ${devStore.referenceId})`);
  console.log('ok: knowledge stores by name across environments');
} finally {
  for (const id of projects) {
    await api.delete('core', `/projects/${id}`).then(
      () => console.log(`deleted project ${id}`),
      (error) => console.log(`could not delete project ${id}: ${error.message}`),
    );
  }
}
