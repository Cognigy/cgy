import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { unpack } from '../src/api/packages.js';
import { MANAGED_ROOTS, connectionVariable, renderFiles, serialize, slug, toYaml } from '../src/project/files.js';
import { buildKeyMap, leftoverIds, normalizePackage } from '../src/project/normalize.js';
import { insideManagedRoots, writeFileSet } from '../src/project/writer.js';
import { samplePackage, zipPackage } from './fixtures/package.js';

test('two exports of the same state normalize to identical documents (R4)', () => {
  assert.deepEqual(normalizePackage(samplePackage('a')), normalizePackage(samplePackage('b')));
});

test('package-local ids become stable keys; none are left over', () => {
  const docs = normalizePackage(samplePackage());
  assert.deepEqual(leftoverIds(docs), []);
  const keys = docs.map((d) => d.key);
  assert.ok(keys.includes('flow:flow-ref'));
  assert.ok(keys.includes('chart@flow:flow-ref'));
  assert.ok(keys.includes('flowSettings@flow:flow-ref'));
  assert.ok(keys.includes('locale:en-US'));
  assert.ok(keys.includes('vgProjectSpeechSettings@project'));
  const chart = docs.find((d) => d.key === 'chart@flow:flow-ref')?.doc as { relations: Array<{ _id: string; node: string; next: string | null }> };
  // relations sorted by node key, references mapped
  assert.deepEqual(chart.relations.map((r) => [r._id, r.node, r.next]), [
    ['rel@nodeData:node-code', 'nodeData:node-code', null],
    ['rel@nodeData:node-start', 'nodeData:node-start', 'nodeData:node-code'],
  ]);
});

test('locales are keyed by name, both as _id and as referenceId', () => {
  const keys = buildKeyMap(samplePackage('a'));
  assert.equal([...keys.values()].filter((k) => k.startsWith('locale')).sort().join(','), 'locale:en-US,localeRef:en-US');
  const agent = normalizePackage(samplePackage()).find((d) => d.type === 'aiAgentV2')?.doc as { localizedData: Array<{ localeReferenceId: string }> };
  assert.equal(agent.localizedData[0]?.localeReferenceId, 'localeRef:en-US');
});

test('volatile and server-computed fields are dropped', () => {
  const text = JSON.stringify(normalizePackage(samplePackage()));
  for (const f of ['createdAt', 'lastChanged', 'projectReference', 'assignedToProjects', 'lastTrainedAt', 'transpiled', 'hasError', '"preview"', 'projectId']) {
    assert.ok(!text.includes(f), `${f} should be gone`);
  }
  assert.ok(!text.includes('5f8e3c2a1b4d6e7f8a9b0c2e'), 'singleton id replaced');
});

test('file layout: one folder per resource, flow parts inside the flow', () => {
  const files = renderFiles(normalizePackage(samplePackage()));
  assert.deepEqual([...files.keys()].sort(), [
    'agents/acme-support/agent.yaml',
    'agents/acme-support/description.md',
    'agents/acme-support/instructions.md',
    'connections/open-ai/connection.yaml',
    'flows/lookup-order/chart.yaml',
    'flows/lookup-order/code/find-order-nodecode.ts',
    'flows/lookup-order/flow.yaml',
    'flows/lookup-order/intents/en-us-itgref.yaml',
    'flows/lookup-order/nodes/find-order-nodecode.yaml',
    'flows/lookup-order/nodes/start-nodestar.yaml',
    'flows/lookup-order/settings.yaml',
    'flows/lookup-order/states/default-stateref.yaml',
    'llms/gpt-4o-mini/llm.yaml',
    'personas/acme/description.md',
    'personas/acme/persona.yaml',
    'project/locales/en-us.yaml',
    'project/speech-settings.yaml',
    'skills/refunds/instructions.md',
    'skills/refunds/skill.yaml',
    'tools/lookup-order/tool.yaml',
  ]);
});

test('text, code and credentials are written the reviewable way', () => {
  const files = renderFiles(normalizePackage(samplePackage()));
  const text = (p: string) => serialize(files.get(p) as never);
  assert.equal(text('agents/acme-support/instructions.md'), 'Line one.\nLine two.');
  assert.deepEqual(parse(text('agents/acme-support/agent.yaml')).localizedData[0].instructions, { $file: 'instructions.md' });
  assert.equal(text('flows/lookup-order/code/find-order-nodecode.ts'), 'const x: number = 1;\ninput.x = x;');
  assert.deepEqual(parse(text('flows/lookup-order/nodes/find-order-nodecode.yaml')).localizedData[0].config, { code: { $file: '../code/find-order-nodecode.ts' } });
  const conn = parse(text('connections/open-ai/connection.yaml'));
  assert.deepEqual(conn.fields, { apiKey: '${env:CGY_CONNECTION_OPEN_AI_APIKEY}' });
  assert.ok(!JSON.stringify([...files.values()]).includes('encrypted-value'));
});

test('YAML is deterministic: $kind first, keys sorted, no folding; a resource\'s own `kind` is kept', () => {
  const yaml = toYaml({ zeta: 1, kind: 'flowExecutionTool', $kind: 'flow', alpha: { b: 1, a: 2 }, long: 'x'.repeat(200) });
  assert.equal(yaml, `$kind: flow\nalpha:\n  a: 2\n  b: 1\nkind: flowExecutionTool\nlong: ${'x'.repeat(200)}\nzeta: 1\n`);
});

test('name clashes get a short id suffix', () => {
  const pkg = samplePackage();
  pkg['aiAgentV2Tool/ffffffffffffffffffffffff'] = { _id: 'ffffffffffffffffffffffff', referenceId: 'tool-ref-2', name: 'Lookup Order', type: 'x' };
  const paths = [...renderFiles(normalizePackage(pkg)).keys()].filter((p) => p.startsWith('tools/'));
  assert.deepEqual(paths.sort(), ['tools/lookup-order-toolref2/tool.yaml', 'tools/lookup-order/tool.yaml']);
});

test('helpers: slug and connection variable names', () => {
  assert.equal(slug('Acme Shop Support!'), 'acme-shop-support');
  assert.equal(slug('Café Ünïcode'), 'cafe-unicode');
  assert.equal(slug('***', 'tool'), 'tool');
  assert.equal(connectionVariable('open-ai', 'apiKey'), 'CGY_CONNECTION_OPEN_AI_APIKEY');
});

test('unpack reads a zip of JSON files', () => {
  const files = unpack(zipPackage({ 'index.json': { a: 1 }, 'flow/x': { b: 2 } }));
  assert.deepEqual(files, { 'index.json': { a: 1 }, 'flow/x': { b: 2 } });
  assert.throws(() => unpack(new Uint8Array([1, 2, 3])), /not a valid zip/);
});

test('writer: adds, changes, deletes, keeps .gitkeep, removes empty folders', () => {
  const root = mkdtempSync(join(tmpdir(), 'cgy-writer-'));
  for (const f of MANAGED_ROOTS) mkdirSync(join(root, f), { recursive: true });
  writeFileSync(join(root, 'agents', '.gitkeep'), '');
  mkdirSync(join(root, 'tools', 'old-tool'), { recursive: true });
  writeFileSync(join(root, 'tools', 'old-tool', 'tool.yaml'), 'kind: x\n');
  writeFileSync(join(root, 'README.md'), 'not managed');

  const files = renderFiles(normalizePackage(samplePackage()));
  const first = writeFileSet(root, files, MANAGED_ROOTS);
  assert.equal(first.added.length, files.size);
  assert.deepEqual(first.deleted, ['tools/old-tool/tool.yaml']);
  assert.ok(!existsSync(join(root, 'tools', 'old-tool')));
  assert.ok(existsSync(join(root, 'agents', '.gitkeep')));
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'not managed');

  const again = writeFileSet(root, renderFiles(normalizePackage(samplePackage('b'))), MANAGED_ROOTS);
  assert.deepEqual([again.added, again.changed, again.deleted, again.unchanged], [[], [], [], files.size]);

  writeFileSync(join(root, 'skills', 'refunds', 'instructions.md'), 'edited');
  const dry = writeFileSet(root, files, MANAGED_ROOTS, true);
  assert.deepEqual(dry.changed, ['skills/refunds/instructions.md']);
  assert.equal(readFileSync(join(root, 'skills', 'refunds', 'instructions.md'), 'utf8'), 'edited', 'dry run writes nothing');
});

test('locale names become safe file-name parts: usual ones stay, others are slugged, clashes get a number', () => {
  const docs = normalizePackage(samplePackage());
  const agent = docs.find((d) => d.type === 'aiAgentV2')?.doc as { localizedData: Array<Record<string, unknown>> };
  const base = agent.localizedData[0] as Record<string, unknown>;
  agent.localizedData = ['en-US', '../../../escape', 'a/b', 'en-us', 'EN US'].map((name, i) => ({
    ...base,
    localeReferenceId: `localeRef:${name}`,
    instructions: `text ${i}`,
  }));
  const files = renderFiles(docs);
  const instructions = [...files.keys()].filter((path) => path.startsWith('agents/') && path.includes('/instructions.')).sort();
  assert.deepEqual(instructions.map((path) => path.slice(path.lastIndexOf('/') + 1)), [
    'instructions.a-b.md',
    'instructions.en-US.md',
    'instructions.en-us-2.md',
    'instructions.en-us-3.md',
    'instructions.escape.md',
  ]);
  // Every file still says what it is: five locales, five files, none overwritten.
  assert.deepEqual(instructions.map((path) => (files.get(path) as { text: string }).text).sort(), ['text 0', 'text 1', 'text 2', 'text 3', 'text 4']);
  assert.ok([...files.keys()].every((path) => insideManagedRoots(path, MANAGED_ROOTS)));
});

test('the writer refuses a path outside the resource folders and writes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'cgy-unsafe-'));
  for (const path of ['agents/x/../../../escape.md', '../escape.md', '/tmp/escape.md', 'agents/x\\..\\y.md', 'agents//x.md', 'elsewhere/x.yaml']) {
    const files = new Map([
      ['agents/ok/agent.yaml', { kind: 'text' as const, text: 'ok' }],
      [path, { kind: 'text' as const, text: 'escape' }],
    ]);
    assert.throws(() => writeFileSet(root, files, MANAGED_ROOTS), (err: Error & { code?: string; details?: { paths: string[] } }) => {
      assert.equal(err.code, 'pull.unsafe_path');
      assert.deepEqual(err.details?.paths, [path]);
      return true;
    });
  }
  assert.equal(existsSync(join(root, 'agents')), false, 'nothing was written');
  assert.equal(existsSync(join(root, '..', 'escape.md')), false);
});
