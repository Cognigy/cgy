// Integration check: cgy pull commits the changes made in Cognigy as the people
// who made them (pull.authors, SPEC.md §9), for every resource type cgy manages.
//
//   npm run build && node --env-file=.env test/integration/pull-authors.mjs
//
// A new project with the source project's files (B is only read). After apply, the
// API key's user changes one resource of every type through the REST API: agent,
// persona, skill, tool, MCP server (new), LLM, flow, a node and a new node and the
// settings of another flow (whose flow itself is not touched), endpoint, project
// settings and locale. Pull must commit every changed file with that user as its
// author; only deleted files may be unattributed. Not covered, because the API
// cannot change them: connections (PATCH takes credentials only, which files hold
// as placeholders) and project speech settings (no REST route).
// Deletes the project, also when a step fails.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from '../../dist/api/client.js';
import { deletePackageQuietly, exportPackage, importGraph, mergePackage, projectInventory, uploadPackage } from '../../dist/api/packages.js';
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
    ['version: 1', 'project: pull-authors', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'cgy-it'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cgy-it@example.com'], { cwd: dir });
  return dir;
}
function cgy(dir, ...args) {
  const r = spawnSync(process.execPath, [cli, '--json', ...args], { cwd: dir, env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, `cgy ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return flatten(JSON.parse(r.stdout));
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

let projectId;
try {
  const source = workspace('source', B);
  cgy(source, 'pull', '--force');

  const create = () => api.post('core', '/projects', { name: `cgy-it-pull-authors-${Date.now()}`, locale: 'en-US', color: 'grey' });
  projectId = (await create().catch(create))._id; // project creation fails now and then (500): retry once
  await copyLlms(B, projectId);
  console.log(`project ${projectId}`);

  const ws = workspace('pull-authors', projectId);
  for (const [path, text] of files(source)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  }
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-q', '-m', 'project'], { cwd: ws });
  cgy(ws, 'apply', '--yes');
  const deployed = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

  // Changes in Cognigy, made by the user the API key belongs to.
  const me = await api.get('core', '/users/me');
  const P = { projectId };
  const list = async (base, path, query = P) => {
    const r = await api.get(base, path, query);
    return r.items ?? r.data ?? r;
  };
  const id = (r) => r._id ?? r.id;
  const stamp = Date.now();
  const [agent] = await list('agents', '/agents');
  await api.patch('agents', `/agents/${id(agent)}`, { description: `Changed in Cognigy ${stamp}` }, P);
  const [persona] = await list('agents', '/agentpersonas');
  await api.patch('agents', `/agentpersonas/${id(persona)}`, { description: `Changed in Cognigy ${stamp}` }, P);
  const [skill] = await list('agents', '/skills');
  await api.patch('agents', `/skills/${id(skill)}`, { instructions: `Changed in Cognigy ${stamp}` }, P);
  const [tool] = await list('agents', '/tools');
  await api.patch('agents', `/tools/${id(tool)}`, { description: `Changed in Cognigy ${stamp}` }, P);
  await api.post('agents', '/mcp-servers', { projectId, name: 'Spike MCP', url: 'https://example.com/mcp', authType: 'none' }, P);
  const [llm] = await list('core', '/largelanguagemodels');
  await api.patch('core', `/largelanguagemodels/${llm._id}`, { description: `Changed in Cognigy ${stamp}` });
  const flows = await list('core', '/flows', { projectId, limit: 50 });
  const [one, two] = flows.filter((f) => (f.name ?? '') !== '');
  await api.patch('core', `/flows/${one._id}`, { description: `Changed in Cognigy ${stamp}` });
  // The other flow: only its parts change, which carry no editor; the flow must name one.
  const before = (await api.get('core', `/flows/${two._id}`)).lastChanged;
  const nodes = (await api.get('core', `/flows/${two._id}/chart/nodes`, { limit: 100 })).items ?? [];
  const start = nodes.find((n) => n.type === 'start') ?? nodes[0];
  await api.patch('core', `/flows/${two._id}/chart/nodes/${start._id}`, { comment: `Changed in Cognigy ${stamp}` });
  await api.post('core', `/flows/${two._id}/chart/nodes`, { type: 'say', extension: '@cognigy/basic-nodes', label: 'Added in Cognigy', target: start._id, mode: 'append', config: { say: { type: 'text', text: ['hi'] } } });
  const settings = await api.get('core', `/flows/${two._id}/settings`);
  await api.patch('core', `/flows/${two._id}/settings`, { useIntentDefaultRepliesAsExamples: !settings.useIntentDefaultRepliesAsExamples });
  const after = await api.get('core', `/flows/${two._id}`);
  assert.ok(after.lastChanged > before && after.lastChangedBy === me._id, 'changing a flow\'s parts marks the flow as changed, by that user');
  const [endpoint] = await list('core', '/endpoints');
  await api.patch('core', `/endpoints/${endpoint._id}`, { name: `Renamed in Cognigy ${stamp}` });
  const project = await api.get('core', `/projects/${projectId}/settings`);
  const generative = JSON.parse(JSON.stringify(project.generativeAISettings ?? {}));
  for (const k of ['intentSentenceGeneration', 'flowGeneration', 'generateNodeOutput', 'lexiconGeneration', 'voiceToVoice', 'askAi']) delete generative.useCasesSettings?.[k];
  await api.patch('core', `/projects/${projectId}/settings`, { generativeAISettings: { ...generative, enabled: !generative.enabled } });
  const [locale] = await list('core', '/locales');
  await api.patch('core', `/locales/${locale._id}`, { nluLanguage: 'en-GB' });

  // Every resource in an export names who changed it, except flow parts (they get their flow's)
  // and the speech settings (no editor recorded; their changes stay unattributed).
  const inventory = await projectInventory(api, projectId);
  const pkg = await exportPackage(api, projectId, inventory.managed.map((r) => r._id), { name: 'cgy-it-authors' });
  const anonymous = new Set(Object.entries(pkg).filter(([f, d]) => f !== 'index.json' && !/^[0-9a-f]{24}$/.test(d.lastChangedBy ?? '')).map(([f]) => f.split('/')[0]));
  assert.deepEqual([...anonymous].sort(), ['chart', 'flowSettings', 'nodeData', 'vgProjectSpeechSettings'], 'types without an editor');

  const pulled = cgy(ws, 'pull');
  assert.equal(pulled.mode, 'merge');
  const named = pulled.authors.filter((a) => a.userId);
  assert.equal(named.length, 1, JSON.stringify(pulled.authors));
  const [author] = named;
  assert.equal(author.userId, me._id);
  assert.equal(author.resolved, true, 'the key can read users');
  const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const expected = {
    agent: /^agents\/[^/]+\/description\.md$/,
    persona: /^personas\/[^/]+\/description\.md$/,
    skill: /^skills\/[^/]+\/instructions\.md$/,
    tool: /^tools\/[^/]+\/tool\.yaml$/,
    'MCP server': /^mcp-servers\/spike-mcp\/mcp-server\.yaml$/,
    LLM: /^llms\/[^/]+\/llm\.yaml$/,
    flow: new RegExp(`^flows/${slug(one.name)}/flow\\.yaml$`),
    node: new RegExp(`^flows/${slug(two.name)}/nodes/start-`),
    'new node': new RegExp(`^flows/${slug(two.name)}/nodes/added-in-cognigy-`),
    chart: new RegExp(`^flows/${slug(two.name)}/chart\\.yaml$`),
    'flow settings': new RegExp(`^flows/${slug(two.name)}/settings\\.yaml$`),
    endpoint: /^endpoints\/renamed-in-cognigy-\d+\/endpoint\.yaml$/,
    'project settings': /^project\/settings\.yaml$/,
    locale: /^project\/locales\/[^/]+\.yaml$/,
  };
  for (const [what, pattern] of Object.entries(expected)) assert.ok(author.files.some((p) => pattern.test(p)), `${what}: no file attributed to the user (${author.files.join(', ')})`);
  const rest = pulled.authors.filter((a) => !a.userId).flatMap((a) => a.files);
  for (const p of rest) assert.ok(!existsSync(join(ws, p)), `${p} is not attributed, but was not deleted`);
  const log = execFileSync('git', ['log', '--no-merges', '--format=%an <%ae>|%cn|%s', `${deployed}..HEAD`], { cwd: ws, encoding: 'utf8' }).trim().split('\n');
  assert.equal(log.length, rest.length > 0 ? 2 : 1, log.join('\n'));
  const [who, committer, subject] = (log.find((l) => l.includes('|cgy pull it: changes by ')) ?? '').split('|');
  assert.equal(who, `${author.name} <${author.email}>`);
  assert.ok(author.email.includes('@') && !author.email.endsWith('.invalid'), 'a real email');
  assert.equal(committer, 'cgy-it', 'the committer is whoever ran cgy');
  assert.match(subject, /^cgy pull it: changes by .+ in '/);
  console.log(`pull committed ${author.files.length} files of ${Object.keys(expected).length} kinds of change as the user who made them; ${rest.length} deleted files unattributed`);

  const again = cgy(ws, 'pull');
  assert.equal(again.merge.alreadyMerged, true, 'a second pull commits nothing');
  console.log('a second pull commits nothing');
  console.log('ok');
} finally {
  if (projectId) {
    await api.delete('core', `/projects/${projectId}`).then(
      () => console.log(`deleted project ${projectId}`),
      (error) => console.log(`could not delete project ${projectId}: ${error.message}`),
    );
  }
}
