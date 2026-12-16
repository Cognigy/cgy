// Integration check: export the managed resources of a project as a package.
//
//   npm run build && node --env-file=.env test/integration/package-export.mjs
//
// Needs CGY_SPIKE_BASE_URL and CGY_SPIKE_API_KEY; skipped without them.

import assert from 'node:assert/strict';
import { ApiClient } from '../../dist/api/client.js';
import { exportPackage, projectInventory } from '../../dist/api/packages.js';

if (!process.env.CGY_SPIKE_BASE_URL || !process.env.CGY_SPIKE_API_KEY) {
  console.log('skipped: CGY_SPIKE_BASE_URL / CGY_SPIKE_API_KEY not set');
  process.exit(0);
}

const projectId = process.env.CGY_IT_PROJECT_ID;
if (!projectId) {
  console.log('skipped: CGY_IT_PROJECT_ID not set (the project to run against)');
  process.exit(0);
}
const api = new ApiClient({ baseUrl: process.env.CGY_SPIKE_BASE_URL, apiKey: process.env.CGY_SPIKE_API_KEY });

const inventory = await projectInventory(api, projectId);
const byType = {};
for (const r of inventory.managed) byType[r.type] = (byType[r.type] ?? 0) + 1;
console.log('managed:', JSON.stringify(byType));
console.log('not managed yet:', JSON.stringify(inventory.unmanaged));
assert.ok(inventory.managed.length > 0);

const t0 = Date.now();
const files = await exportPackage(api, projectId, inventory.managed.map((r) => r._id), { name: 'cgy-it-export' });
const types = {};
for (const name of Object.keys(files)) {
  const t = name.includes('/') ? name.split('/')[0] : name;
  types[t] = (types[t] ?? 0) + 1;
}
console.log(`exported in ${Date.now() - t0} ms:`, JSON.stringify(types));
assert.ok(files['index.json'], 'index.json present');

const packages = await api.get('core', '/packages', { projectId, limit: 100 });
const left = (packages.items ?? []).filter((p) => String(p.name).startsWith('cgy-it-export'));
console.log(`packages left behind: ${left.length}`);
assert.equal(left.length, 0);
