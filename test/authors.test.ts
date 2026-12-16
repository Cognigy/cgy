import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPaths, groupByAuthor } from '../src/project/authors.js';
import { renderFilesWithOwners } from '../src/project/files.js';
import { changeAuthorOf, changeAuthors, normalizePackage } from '../src/project/normalize.js';
import { samplePackage } from './fixtures/package.js';

// pull.authors (SPEC.md §9): the environment's changes are committed as the people who made them.

const JANE = 'a'.repeat(24);
const MAX = 'b'.repeat(24);

test('changeAuthorOf: a person who changed the resource; platform ids and junk are nobody', () => {
  assert.deepEqual(changeAuthorOf({ lastChangedBy: JANE, lastChanged: 1795000000 }), { userId: JANE, at: 1795000000 });
  assert.deepEqual(changeAuthorOf({ lastChangedBy: JANE, lastChanged: 1795000000123 }), { userId: JANE, at: 1795000000 }, 'milliseconds');
  assert.deepEqual(changeAuthorOf({ lastChangedBy: JANE }), { userId: JANE });
  assert.equal(changeAuthorOf({ lastChangedBy: '0'.repeat(24) }), undefined, 'the platform itself');
  assert.equal(changeAuthorOf({ lastChangedBy: 'u' }), undefined);
  assert.equal(changeAuthorOf({}), undefined);
});

test('changeAuthors: keyed like the normalized documents; the files say whose resource they are', () => {
  const pkg = samplePackage();
  for (const doc of Object.values(pkg) as Array<Record<string, unknown>>) {
    if (doc.referenceId === 'skill-ref') Object.assign(doc, { lastChangedBy: JANE, lastChanged: 1795000000 });
  }
  const authors = changeAuthors(pkg);
  const { files, owners } = renderFilesWithOwners(normalizePackage(pkg));
  const skillFiles = [...files.keys()].filter((p) => owners.get(p) === 'aiAgentV2Skill:skill-ref');
  assert.deepEqual(skillFiles.sort(), ['skills/refunds/instructions.md', 'skills/refunds/skill.yaml']);
  assert.deepEqual(authors.get('aiAgentV2Skill:skill-ref'), { userId: JANE, at: 1795000000 });
  assert.ok([...files.keys()].every((p) => owners.has(p)), 'every file has an owner');
});

test("changeAuthors: flow parts have no editor of their own and get their flow's", () => {
  const pkg = samplePackage();
  const flow = Object.values(pkg).find((d) => (d as Record<string, unknown>).referenceId === 'flow-ref') as Record<string, unknown>;
  Object.assign(flow, { lastChangedBy: MAX, lastChanged: 1795000200 });
  const authors = changeAuthors(pkg);
  const { files, owners } = renderFilesWithOwners(normalizePackage(pkg));
  const flowFiles = [...files.keys()].filter((p) => p.startsWith('flows/'));
  assert.ok(flowFiles.some((p) => p.includes('/nodes/')) && flowFiles.some((p) => p.endsWith('chart.yaml')) && flowFiles.some((p) => p.includes('/code/')));
  for (const p of flowFiles) assert.deepEqual(authors.get(owners.get(p) as string), { userId: MAX, at: 1795000200 }, p);
  assert.equal(authors.get('aiAgentV2Skill:skill-ref'), undefined, 'other resources keep their own (none here)');
});

test('groupByAuthor: one group per person, oldest change first; deletes and unknown owners last', () => {
  const base = new Map([['a.yaml', '1'], ['b.yaml', '1'], ['c.yaml', '1'], ['gone.yaml', '1'], ['x/.gitkeep', '']]);
  const next = new Map([['a.yaml', '2'], ['b.yaml', '2'], ['c.yaml', '1'], ['new.yaml', '1'], ['d.yaml', '2']]);
  const owners = new Map([['a.yaml', 'A'], ['b.yaml', 'B'], ['c.yaml', 'A'], ['new.yaml', 'A'], ['d.yaml', 'D']]);
  const authors = new Map([['A', { userId: MAX, at: 20 }], ['B', { userId: JANE, at: 10 }]]);
  assert.deepEqual(groupByAuthor(base, next, owners, authors), [
    { userId: JANE, at: 10, paths: ['b.yaml'] },
    { userId: MAX, at: 20, paths: ['a.yaml', 'new.yaml'] },
    { paths: ['d.yaml', 'gone.yaml'] },
  ]);
  assert.deepEqual(groupByAuthor(base, base, owners, authors), [], 'nothing changed');
});

test('applyPaths: takes the named files from next, deletes the ones next has not', () => {
  const base = new Map([['a', '1'], ['b', '1']]);
  const next = new Map([['a', '2'], ['c', '1']]);
  assert.deepEqual([...applyPaths(base, next, ['a', 'b'])], [['a', '2']]);
  assert.deepEqual([...applyPaths(base, next, ['c'])], [['a', '1'], ['b', '1'], ['c', '1']]);
});
