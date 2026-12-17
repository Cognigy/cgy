import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MIN_NODE_MAJOR, unsupportedNode } from '../src/node-version.js';

test('cgy warns on a Node.js older than package.json engines', () => {
  const engines = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { engines: { node: string } }).engines.node;
  assert.equal(engines, `>=${MIN_NODE_MAJOR}`);
  assert.equal(unsupportedNode('v24.0.0'), undefined);
  assert.equal(unsupportedNode('v26.13.1'), undefined);
  assert.equal(unsupportedNode('v22.22.0'), 'cgy is built and tested for Node.js 24 or later; this is Node.js v22.22.0. If something fails, update Node.js first (https://nodejs.org).');
  assert.match(unsupportedNode('v18.20.4') ?? '', /for Node\.js 24 or later/);
  assert.match(unsupportedNode('garbage') ?? '', /for Node\.js 24/);
});
