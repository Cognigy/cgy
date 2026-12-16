import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { parse } from 'yaml';
import { MANAGED_ROOTS } from '../src/project/files.js';
import { normalizePackage } from '../src/project/normalize.js';
import { writeFileSet } from '../src/project/writer.js';
import { FakeCognigy, KEY, PROJECT_ID } from './fixtures/fake-cognigy.js';
import { samplePackage, sampleProjectFiles } from './fixtures/package.js';
import { runCli } from './helpers.js';

const fake = new FakeCognigy();
before(() => fake.start());
after(() => fake.stop());
beforeEach(() => {
  fake.state = normalizePackage(samplePackage());
  fake.lexicons = [];
  fake.merges = [];
});
const env = { CGY_DEV_API_KEY: KEY };

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-add-'));
  writeFileSet(dir, sampleProjectFiles(), MANAGED_ROOTS);
  writeFileSync(join(dir, 'cognigy.yaml'), `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${fake.baseUrl}\n    projectRef: "${PROJECT_ID}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

const read = (dir: string, p: string) => readFileSync(join(dir, p), 'utf8');

test('add skill: files with the expected fields, attached to an agent, valid', async () => {
  const dir = project();
  const r = await runCli(['--json', 'add', 'skill', 'Order Tracking', '--description', 'Use when the customer asks where an order is.', '--agent', 'acme-support'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.name, 'order-tracking', 'skill names are normalized');
  assert.match(out.referenceId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(out.created, ['skills/order-tracking/skill.yaml', 'skills/order-tracking/instructions.md']);
  assert.deepEqual(out.changed, ['agents/acme-support/agent.yaml']);

  assert.deepEqual(parse(read(dir, 'skills/order-tracking/skill.yaml')), {
    $kind: 'aiAgentV2Skill',
    description: 'Use when the customer asks where an order is.',
    instructions: { $file: 'instructions.md' },
    name: 'order-tracking',
    referenceId: out.referenceId,
    source: 'user',
  });
  const agent = parse(read(dir, 'agents/acme-support/agent.yaml'));
  assert.deepEqual(agent.localizedData[0].skillReferenceIds, ['skill-ref', out.referenceId]);
  assert.deepEqual(agent.localizedData[0].instructions, { $file: 'instructions.md' }, 'the agent file keeps its $file references');

  const v = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(v.exitCode, 0, v.stdout);
  assert.deepEqual(JSON.parse(v.stdout).todos, ['skills/order-tracking/instructions.md']);
  const warned = await runCli(['validate'], { cwd: dir, env });
  assert.match(warned.stdout, /^⚠ skills\/order-tracking\/instructions\.md still contains TODO text$/m);
});

test('add skill: duplicates and missing description are usage errors', async () => {
  const dir = project();
  assert.equal((await runCli(['add', 'skill', 'refunds', '--description', 'x'], { cwd: dir, env })).exitCode, 2);
  const noDesc = await runCli(['add', 'skill', 'new-one'], { cwd: dir, env });
  assert.equal(noDesc.exitCode, 2);
  assert.match(noDesc.stderr, /--description/);
  assert.equal((await runCli(['add', 'skill', 'x', '--description', 'y', '--agent', 'nobody'], { cwd: dir, env })).exitCode, 2);
});

test('add agent: uses the only persona, the project LLM and the primary locale', async () => {
  const dir = project();
  const r = await runCli(['--json', 'add', 'agent', 'Billing Support', '--role', 'Billing specialist'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.created.sort(), ['agents/billing-support/agent.yaml', 'agents/billing-support/description.md', 'agents/billing-support/instructions.md']);
  const agent = parse(read(dir, 'agents/billing-support/agent.yaml'));
  assert.equal(agent.$kind, 'aiAgentV2');
  assert.equal(agent.agentType, 'text');
  assert.equal(agent.largeLanguageModelReferenceId, 'llm-ref');
  assert.equal(agent.localizedData[0].personaReferenceId, 'persona-ref');
  assert.equal(agent.localizedData[0].localeReferenceId, 'localeRef:en-US');
  assert.equal(agent.localizedData[0].name, 'Billing Support');
  assert.equal(agent.localizedData[0].role, 'Billing specialist');
  assert.equal((await runCli(['validate'], { cwd: dir, env })).exitCode, 0);
});

test('add agent: with several personas, --persona is required', async () => {
  const dir = project();
  await runCli(['add', 'persona', 'Second Brand'], { cwd: dir, env });
  const r = await runCli(['add', 'agent', 'X'], { cwd: dir, env });
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /Choose a persona with --persona: acme, second-brand/);
  assert.equal((await runCli(['add', 'agent', 'X', '--persona', 'Second Brand'], { cwd: dir, env })).exitCode, 0);
});

test('add agent: an embedding model is not a choice for the agent\'s LLM', async () => {
  const dir = project();
  mkdirSync(join(dir, 'llms', 'embeddings'), { recursive: true });
  writeFileSync(join(dir, 'llms', 'embeddings', 'llm.yaml'), '$kind: largeLanguageModel\nisDefault: false\nmodelGroup: embedding\nmodelType: text-embedding-3-small\nname: embeddings\nreferenceId: llm-embed\n');
  const r = await runCli(['--json', 'add', 'agent', 'X'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.match(readFileSync(join(dir, 'agents', 'x', 'agent.yaml'), 'utf8'), /largeLanguageModelReferenceId: llm-ref/);
});

test('add persona copies a working voice configuration', async () => {
  const dir = project();
  const acme = join(dir, 'personas', 'acme', 'persona.yaml');
  writeFileSync(acme, read(dir, 'personas/acme/persona.yaml').replace('$kind: aiAgentV2Persona\n', '$kind: aiAgentV2Persona\nvoiceConfig:\n  ttsVendor: Microsoft\n  ttsVoice: en-US-AvaNeural\n'));
  const r = await runCli(['--json', 'add', 'persona', 'Second Brand'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  const persona = parse(read(dir, 'personas/second-brand/persona.yaml'));
  assert.deepEqual(persona.voiceConfig, { ttsVendor: 'Microsoft', ttsVoice: 'en-US-AvaNeural' });
  assert.equal(persona.speakingStyle.formality, 'professional');
});

test('validate reports references to resources that are not in the files', async () => {
  const dir = project();
  rmSync(join(dir, 'tools', 'lookup-order'), { recursive: true });
  cpSync(join(dir, 'skills', 'refunds'), join(dir, 'skills', 'copy'), { recursive: true });
  rmSync(join(dir, 'skills', 'copy'), { recursive: true });
  const r = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(JSON.parse(r.stdout).error.details.issues, [
    { path: 'agents/acme-support/agent.yaml', message: 'toolReferenceIds points at tool tool-ref, which is not in the files' },
    { path: 'skills/refunds/skill.yaml', message: 'bundledTools points at tool tool-ref, which is not in the files' },
  ]);
});

test('an added skill applies: imported as new, the agent replaced, verified', async () => {
  const dir = project();
  await runCli(['add', 'skill', 'order-tracking', '--description', 'Use for order questions.', '--agent', 'Acme Support'], { cwd: dir, env });
  writeFileSync(join(dir, 'skills', 'order-tracking', 'instructions.md'), '1. Ask for the order number.\n2. Look it up.\n');

  const plan = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout);
  assert.deepEqual(plan.creates.map((c: { resource: string }) => c.resource), ['skills/order-tracking']);
  assert.deepEqual(plan.updates.map((u: { resource: string }) => u.resource), ['agents/acme-support']);

  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.imported, 2);
  assert.deepEqual([out.remaining.creates, out.remaining.updates, out.remaining.deletes], [[], [], []]);
  assert.deepEqual(Object.values(Object.fromEntries((fake.merges[0]?.strategies ?? []).map((s) => [s._id, s.identityConflictStrategy]))).sort(), ['re-identify', 'replace']);
});

test('add tool: a new tool Flow (Start, Code, Tool Result, End), the tool pointing at it, attached to an agent', async () => {
  const dir = project();
  const r = await runCli(['--json', 'add', 'tool', 'Check Stock', '--description', 'Check availability.', '--param', 'sku:The product SKU', '--param', 'store: Store number', '--agent', 'acme-support'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.name, 'check_stock', 'tool names are lowercase_with_underscores');
  assert.deepEqual(out.changed, ['agents/acme-support/agent.yaml']);
  assert.ok(out.created.includes('tools/check-stock/tool.yaml'));
  assert.ok(out.created.includes('flows/check-stock/flow.yaml'));

  const tool = parse(read(dir, 'tools/check-stock/tool.yaml'));
  const flow = parse(read(dir, 'flows/check-stock/flow.yaml'));
  assert.equal(flow.kind, 'flowExecutionTool');
  assert.equal(flow.name, 'Check Stock');
  assert.deepEqual(
    tool.parameters.map((p: { key: string; mode: string; value: unknown }) => [p.key, p.mode, p.value]),
    [
      ['flowReferenceId', 'dynamic', flow.referenceId],
      ['sku', 'aiFilled', null],
      ['store', 'aiFilled', null],
    ],
  );
  assert.deepEqual(parse(read(dir, 'agents/acme-support/agent.yaml')).localizedData[0].toolReferenceIds, ['tool-ref', out.referenceId]);

  // The chain runs Start → Prepare Result → Tool Result → End; relations sorted like pull writes them.
  const chart = parse(read(dir, 'flows/check-stock/chart.yaml'));
  const label = new Map<string, string>(out.created.filter((p: string) => p.includes('/nodes/')).map((p: string) => [`nodeData:${parse(read(dir, p)).referenceId}`, parse(read(dir, p)).label]));
  const next = new Map<string, string | null>(chart.relations.map((rel: { node: string; next: string | null }) => [rel.node, rel.next]));
  const order: Array<string | undefined> = [];
  for (let n: string | null | undefined = [...label].find(([, l]) => l === 'Start')?.[0]; n; n = next.get(n)) order.push(label.get(n));
  assert.deepEqual(order, ['Start', 'Prepare Result', 'Tool Result', 'End']);
  assert.deepEqual(chart.relations.map((rel: { node: string }) => rel.node), [...chart.relations.map((rel: { node: string }) => rel.node)].sort());

  const v = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(v.exitCode, 0, v.stdout);
  assert.equal(JSON.parse(v.stdout).todos.length, 1, 'the Code node template has a TODO');
  assert.match(JSON.parse(v.stdout).todos[0], /^flows\/check-stock\/code\/prepare-result-[0-9a-f]{8}\.ts$/);
});

test('add tool --flow uses an existing tool Flow; a tool that applies is verified', async () => {
  const dir = project();
  const r = await runCli(['--json', 'add', 'tool', 'lookup_again', '--description', 'Look up again.', '--flow', 'Lookup Order'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).created, ['tools/lookup-again/tool.yaml']);
  assert.equal(parse(read(dir, 'tools/lookup-again/tool.yaml')).parameters[0].value, 'flow-ref');
  const applied = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(applied.exitCode, 0, applied.stdout + applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).remaining.creates, []);
});

test('add tool: usage errors', async () => {
  const dir = project();
  assert.equal((await runCli(['add', 'tool', 'x', '--description', 'd', '--param', 'no-colon'], { cwd: dir, env })).exitCode, 2);
  assert.equal((await runCli(['add', 'tool', 'x', '--description', 'd', '--param', 'flowReferenceId:x'], { cwd: dir, env })).exitCode, 2);
  assert.equal((await runCli(['add', 'tool', 'x', '--description', 'd', '--flow', 'nope'], { cwd: dir, env })).exitCode, 2);
  assert.equal((await runCli(['add', 'tool', 'lookup_order', '--description', 'd'], { cwd: dir, env })).exitCode, 2, 'duplicate name');
});

test('add flow: a tool Flow by default; a pre-turn Flow ends in Continue to AI Agent and an agent has at most one', async () => {
  const dir = project();
  const tool = await runCli(['--json', 'add', 'flow', 'Check Stock'], { cwd: dir, env });
  assert.equal(tool.exitCode, 0, tool.stderr);
  assert.equal(parse(read(dir, 'flows/check-stock/flow.yaml')).kind, 'flowExecutionTool');

  const pre = await runCli(['--json', 'add', 'flow', 'Add Context', '--type', 'pre-turn'], { cwd: dir, env });
  assert.equal(pre.exitCode, 0, pre.stderr);
  const created = JSON.parse(pre.stdout).created as string[];
  assert.equal(parse(read(dir, 'flows/add-context/flow.yaml')).kind, 'preTurnFlow');
  assert.ok(created.some((p) => p.includes('/nodes/continue-to-ai-agent-')));
  assert.ok(!created.some((p) => p.includes('/code/')), 'no Code node in a pre-turn template');

  const taken = await runCli(['add', 'flow', 'Other', '--type', 'pre-turn', '--agent', 'acme-support'], { cwd: dir, env });
  assert.equal(taken.exitCode, 2);
  assert.match(taken.stderr, /already has a pre-turn Flow/);
  assert.equal((await runCli(['add', 'flow', 'X', '--type', 'chat'], { cwd: dir, env })).exitCode, 2);
  assert.equal((await runCli(['add', 'flow', 'Y', '--agent', 'acme-support'], { cwd: dir, env })).exitCode, 2, '--agent only for pre-turn');
});

test('add flow --type pre-turn --agent sets the hook of an agent without one', async () => {
  const dir = project();
  const file = join(dir, 'agents', 'acme-support', 'agent.yaml');
  const agent = parse(read(dir, 'agents/acme-support/agent.yaml'));
  delete agent.hooks;
  writeFileSync(file, (await import('../src/project/files.js')).toYaml(agent));
  const r = await runCli(['--json', 'add', 'flow', 'Add Context', '--type', 'pre-turn', '--agent', 'acme-support'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.deepEqual(parse(read(dir, 'agents/acme-support/agent.yaml')).hooks, { preTurn: [{ handler: { flowReferenceId: JSON.parse(r.stdout).referenceId, kind: 'conversationFlow' } }] });
});

test('add mcp-server: the fields the platform stores; auth needs a connection; credentials never as headers', async () => {
  const dir = project();
  const r = await runCli(['--json', 'add', 'mcp-server', 'Order API', '--url', 'https://mcp.example.com/mcp', '--header', 'X-Tenant:acme'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.created, ['mcp-servers/order-api/mcp-server.yaml']);
  assert.deepEqual(parse(read(dir, 'mcp-servers/order-api/mcp-server.yaml')), {
    $kind: 'aiAgentV2McpServer',
    authType: 'none',
    headers: { 'X-Tenant': 'acme' },
    name: 'Order API',
    referenceId: out.referenceId,
    timeoutSeconds: 12,
    url: 'https://mcp.example.com/mcp',
  });

  const authed = await runCli(['--json', 'add', 'mcp-server', 'CRM', '--url', 'https://crm.example.com/mcp', '--auth', 'customHeader', '--connection', 'Open AI', '--timeout', '30'], { cwd: dir, env });
  assert.equal(authed.exitCode, 0, authed.stdout + authed.stderr);
  const crm = parse(read(dir, 'mcp-servers/crm/mcp-server.yaml'));
  assert.equal(crm.authConnectionReferenceId, 'conn-ref');
  assert.equal(crm.timeoutSeconds, 30);
  assert.ok(!('headers' in crm), 'empty headers are left out, as the platform stores them');
  assert.equal((await runCli(['--json', 'validate'], { cwd: dir, env })).exitCode, 0);

  const usage = async (...args: string[]) => (await runCli(['add', 'mcp-server', 'x', ...args], { cwd: dir, env })).exitCode;
  assert.equal(await usage('--url', 'https://x.example.com', '--auth', 'oAuth2'), 2, 'auth without a connection');
  assert.equal(await usage('--url', 'https://x.example.com', '--connection', 'Open AI'), 2, 'a connection without auth');
  assert.equal(await usage('--url', 'https://x.example.com', '--auth', 'basic'), 2);
  assert.equal(await usage('--url', 'ftp://x.example.com'), 2);
  assert.equal(await usage('--url', 'not a url'), 2);
  assert.equal(await usage('--url', 'https://x.example.com', '--timeout', '0'), 2);
  const secret = await runCli(['add', 'mcp-server', 'x', '--url', 'https://x.example.com', '--header', 'Authorization:Bearer abc'], { cwd: dir, env });
  assert.equal(secret.exitCode, 2);
  assert.match(secret.stderr, /looks like a credential/);
  assert.ok(!existsSync(join(dir, 'mcp-servers', 'x')), 'nothing written');
});

test('validate: an MCP server must point at a connection in the files', async () => {
  const dir = project();
  await runCli(['add', 'mcp-server', 'CRM', '--url', 'https://crm.example.com/mcp', '--auth', 'oAuth2', '--connection', 'open-ai'], { cwd: dir, env });
  rmSync(join(dir, 'connections'), { recursive: true });
  rmSync(join(dir, 'llms'), { recursive: true });
  const r = await runCli(['--json', 'validate'], { cwd: dir, env });
  assert.equal(r.exitCode, 1);
  assert.ok(
    JSON.parse(r.stdout).error.details.issues.some((i: { path: string; message: string }) => i.path === 'mcp-servers/crm/mcp-server.yaml' && /authConnectionReferenceId points at connection conn-ref/.test(i.message)),
    r.stdout,
  );
});

test('an added MCP server applies: imported, pulled back the same, verified', async () => {
  const dir = project();
  await runCli(['add', 'mcp-server', 'Order API', '--url', 'https://mcp.example.com/mcp'], { cwd: dir, env });
  const plan = JSON.parse((await runCli(['--json', 'plan'], { cwd: dir, env })).stdout);
  assert.deepEqual(plan.creates.map((c: { resource: string }) => c.resource), ['mcp-servers/order-api']);
  const r = await runCli(['--json', 'apply', '--yes'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.imported, 1);
  assert.deepEqual([out.remaining.creates, out.remaining.updates, out.remaining.deletes], [[], [], []]);
});
