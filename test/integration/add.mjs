// Integration check: resources created with `cgy add` deploy to a real environment.
//
//   npm run build && node --env-file=.env test/integration/add.mjs
//
// CHANGES the the project in CGY_IT_PROJECT_ID:
// adds a skill (attached to the agent), a persona and an agent with `cgy add`,
// applies, checks them on the platform, then removes them again and applies.
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from '../../dist/api/client.js';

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
const dir = mkdtempSync(join(tmpdir(), 'cgy-it-add-'));
writeFileSync(
  join(dir, 'cognigy.yaml'),
  ['version: 1', 'project: integration', 'environments:', '  it:', '    baseUrl: ${env:CGY_SPIKE_BASE_URL}', `    projectRef: "${projectId}"`, '    apiKey: ${env:CGY_SPIKE_API_KEY}', ''].join('\n'),
);
const git = (...a) => execFileSync('git', ['-c', 'user.name=cgy-it', '-c', 'user.email=cgy-it@example.com', ...a], { cwd: dir, stdio: 'pipe' }).toString();
const cgy = (...a) => spawnSync(process.execPath, [cli, ...a], { cwd: dir, env: process.env, encoding: 'utf8' });
const ok = (r) => {
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : undefined;
};

git('init', '-q', '-b', 'main');
ok(cgy('--json', 'pull', '--force'));
git('add', '.');
git('commit', '-q', '-m', 'pulled');

// Leftovers from an interrupted earlier run: remove them (and the agent's link to the skill) first.
const leftovers = ['skills/order-tracking', 'agents/spike-billing', 'personas/spike-brand'].filter((p) => existsSync(join(dir, p)));
if (leftovers.length > 0) {
  const staleSkill = existsSync(join(dir, 'skills/order-tracking/skill.yaml'))
    ? readFileSync(join(dir, 'skills/order-tracking/skill.yaml'), 'utf8').match(/referenceId: (\S+)/)?.[1]
    : undefined;
  for (const p of leftovers) rmSync(join(dir, p), { recursive: true });
  if (staleSkill) {
    const acmeFile = join(dir, 'agents', 'acme-shop-support', 'agent.yaml');
    writeFileSync(acmeFile, readFileSync(acmeFile, 'utf8').split('\n').filter((l) => l.trim() !== `- ${staleSkill}`).join('\n'));
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'clean up an earlier run');
  ok(cgy('--json', 'apply', '--yes'));
  console.log(`cleaned up leftovers: ${leftovers.join(', ')}`);
}

// 1. Add resources with cgy add, and replace the TODO text.
const skill = ok(cgy('--json', 'add', 'skill', 'Order Tracking', '--description', 'Use when the customer asks where an order is or when it arrives.', '--agent', 'acme-shop-support'));
writeFileSync(join(dir, 'skills', 'order-tracking', 'instructions.md'), '1. Ask for the order number if it is missing.\n2. Call lookup_order.\n3. Give the status and delivery date in one sentence.\n');
const persona = ok(cgy('--json', 'add', 'persona', 'Spike Brand'));
writeFileSync(join(dir, 'personas', 'spike-brand', 'description.md'), 'A calm, precise brand used for CLI integration tests.\n');
const agent = ok(cgy('--json', 'add', 'agent', 'Spike Billing', '--role', 'Billing specialist', '--persona', 'spike-brand', '--llm', 'gpt-4o-mini'));
writeFileSync(join(dir, 'agents', 'spike-billing', 'description.md'), 'Sam, who answers billing questions for Acme.\n');
writeFileSync(join(dir, 'agents', 'spike-billing', 'instructions.md'), 'Answer questions about invoices and payments. Never invent amounts.\n');
console.log(`added: skill ${skill.referenceId}, persona ${persona.referenceId}, agent ${agent.referenceId}`);

const valid = ok(cgy('--json', 'validate'));
assert.deepEqual(valid.todos, []);
const plan = ok(cgy('--json', 'plan'));
console.log('plan:', JSON.stringify({ creates: plan.creates.map((c) => c.resource), updates: plan.updates.map((u) => u.resource) }));
git('add', '-A');
git('commit', '-q', '-m', 'add skill, persona, agent');

// 2. Apply: the templates must have every field the platform needs (verify must be clean).
let t0 = Date.now();
const applied = ok(cgy('--json', 'apply', '--yes'));
console.log(`apply (${Date.now() - t0} ms): imported ${applied.imported}, remaining ${JSON.stringify({ c: applied.remaining.creates.length, u: applied.remaining.updates.length, d: applied.remaining.deletes.length })}`);

// 3. Read them back from the platform.
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });
const agents = (await api.cognigy.indexAgents({ projectId, limit: 100 })).items;
const billing = agents.find((a) => a.referenceId === agent.referenceId);
const acme = agents.find((a) => a.name === 'Acme Shop Support');
assert.ok(billing, 'new agent exists');
console.log(`platform: agent '${billing.name}' (role '${billing.role}') persona ${billing.personaReferenceId === persona.referenceId ? 'linked' : 'NOT linked'}; Acme Shop Support has the new skill: ${acme.skillReferenceIds.includes(skill.referenceId)}`);
assert.equal(billing.personaReferenceId, persona.referenceId);
assert.ok(acme.skillReferenceIds.includes(skill.referenceId));

// 4. Remove them again (and the skill from the agent); apply deletes them.
rmSync(join(dir, 'skills', 'order-tracking'), { recursive: true });
rmSync(join(dir, 'agents', 'spike-billing'), { recursive: true });
rmSync(join(dir, 'personas', 'spike-brand'), { recursive: true });
git('checkout', 'HEAD~1', '--', 'agents/acme-shop-support/agent.yaml');
git('add', '-A');
git('commit', '-q', '-m', 'remove them again');
t0 = Date.now();
const removed = ok(cgy('--json', 'apply', '--yes'));
console.log(`cleanup apply (${Date.now() - t0} ms): imported ${removed.imported}, deleted ${JSON.stringify(removed.deleted)}, remaining ${JSON.stringify({ c: removed.remaining.creates.length, u: removed.remaining.updates.length, d: removed.remaining.deletes.length })}`);
const finalPlan = cgy('--json', 'plan', '--detailed-exitcode');
assert.equal(finalPlan.status, 0, 'back to the start');
console.log('ok: project B is back to where it started');
