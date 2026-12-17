import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');

test('releases: from main, published with provenance and the shrinkwrap, committed back', () => {
  const config = JSON.parse(read('.releaserc.json')) as { branches: unknown[]; plugins: Array<string | [string, Record<string, unknown>]> };
  assert.deepEqual(config.branches, ['main']);
  const plugin = (name: string) => config.plugins.find((p) => (Array.isArray(p) ? p[0] : p) === name);
  const options = (name: string) => (plugin(name) as [string, Record<string, unknown>])[1];
  // Published once, by the exec plugin: the npm plugin only writes the version.
  assert.equal(options('@semantic-release/npm').npmPublish, false);
  assert.equal(options('@semantic-release/exec').publishCmd, 'cp package-lock.json npm-shrinkwrap.json && npm publish --provenance --access public');
  assert.deepEqual(options('@semantic-release/git').assets, ['CHANGELOG.md', 'package.json', 'package-lock.json']);
  // Order: the version is written and committed before the publish.
  const names = config.plugins.map((p) => (Array.isArray(p) ? p[0] : p));
  assert.ok(names.indexOf('@semantic-release/npm') < names.indexOf('@semantic-release/git'));
  assert.ok(names.indexOf('@semantic-release/git') < names.indexOf('@semantic-release/exec'));

  const pkg = JSON.parse(read('package.json')) as Record<string, unknown> & { files: string[]; scripts: Record<string, string> };
  assert.equal('private' in pkg, false);
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  // Without it in `files`, npm leaves the shrinkwrap out of the tarball.
  assert.ok(pkg.files.includes('npm-shrinkwrap.json'));
  assert.equal(pkg.scripts.prepack, 'npm run build');
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.equal((pkg.repository as { url: string }).url, 'https://github.com/Cognigy/cgy', 'trusted publishing and provenance compare it exactly');
  assert.match(read('.gitignore'), /^npm-shrinkwrap\.json$/m);
});
