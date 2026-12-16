import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers.js';

const PROJECT_ID = '5f8e3c2a1b4d6e7f8a9b0c1d';
const KEY = 'test-key-123';

type Handler = (req: IncomingMessage, url: URL) => { status: number; body?: unknown };
let handler: Handler;
let server: Server;
let baseUrl: string;
const seen: string[] = [];

before(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // The core API answers at /v2.0 (REST client) and /new/v2.0 (OpenAPI spec); treat them alike.
    url.pathname = url.pathname.replace(/^\/new\/v2\.0\//, '/v2.0/');
    seen.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers['x-api-key'] !== KEY) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: 'Unauthorized' }));
      return;
    }
    const r = handler(req, url);
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(r.body === undefined ? '' : JSON.stringify(r.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const cognigy: Handler = (_req, url) => {
  if (url.pathname === `/v2.0/projects/${PROJECT_ID}`) return { status: 200, body: { _id: PROJECT_ID, name: 'Acme Shop Support' } };
  if (url.pathname === '/v2.0/projects') {
    return {
      status: 200,
      body: {
        items: [
          { _id: PROJECT_ID, name: 'Acme Shop Support' },
          { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Twin' },
          { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Twin' },
          { _id: 'cccccccccccccccccccccccc', name: 'Acme Shop Support (old)' },
        ],
      },
    };
  }
  if (url.pathname === '/v1/agents') return { status: 200, body: { items: [] } };
  return { status: 404, body: { detail: 'not found' } };
};

function git(dir: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, stdio: 'pipe' });
}

function project(projectRef = PROJECT_ID, withGit = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-status-'));
  writeFileSync(
    join(dir, 'cognigy.yaml'),
    `version: 1\nproject: acme\nenvironments:\n  dev:\n    baseUrl: ${baseUrl}\n    projectRef: "${projectRef}"\n    apiKey: \${env:CGY_DEV_API_KEY}\n    protected: true\n`,
  );
  if (withGit) {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'first deploy');
    git(dir, 'tag', 'cgy/deployed/dev');
  }
  return dir;
}

const env = { CGY_DEV_API_KEY: KEY };

test('status: project by ID, Agents API, deployed tag and git state', async () => {
  handler = cognigy;
  const dir = project();
  writeFileSync(join(dir, 'new-file.txt'), 'x');
  const r = await runCli(['--json', 'status'], { cwd: dir, env });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const s = JSON.parse(r.stdout);
  assert.deepEqual(s.project, { id: PROJECT_ID, name: 'Acme Shop Support' });
  assert.equal(s.protected, true);
  assert.equal(s.agentsApi, 'available');
  assert.equal(s.deployed.tag, 'cgy/deployed/dev');
  assert.equal(s.deployed.subject, 'first deploy');
  assert.equal(s.git.branch, 'main');
  assert.equal(s.git.dirty, true);
  assert.equal(s.drift.checked, false, 'this fake cannot export: status still works');
  assert.match(s.drift.reason, /could not read the environment/);
});

test('status text output', async () => {
  handler = cognigy;
  const r = await runCli(['status'], { cwd: project(), env });
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /^Environment {2}dev \(protected\)$/m);
  assert.match(r.stdout, /^Deployed {5}[0-9a-f]{7} first deploy/m);
  assert.match(r.stderr, /Checking 'dev'/);
});

test('status: project by exact name; ambiguous names fail with the IDs as a hint', async () => {
  handler = cognigy;
  const byName = await runCli(['--json', 'status'], { cwd: project('Acme Shop Support', false), env });
  assert.equal(byName.exitCode, 0, byName.stdout);
  assert.equal(JSON.parse(byName.stdout).project.id, PROJECT_ID);
  assert.equal(JSON.parse(byName.stdout).git.repository, false);
  assert.equal(JSON.parse(byName.stdout).deployed, null);

  const twin = await runCli(['--json', 'status'], { cwd: project('Twin', false), env });
  assert.equal(twin.exitCode, 1);
  const err = JSON.parse(twin.stdout).error;
  assert.equal(err.code, 'project.ambiguous');
  assert.match(err.hint, /aaaaaaaaaaaaaaaaaaaaaaaa, bbbbbbbbbbbbbbbbbbbbbbbb/);
});

test('status: unknown project ID is a clear error', async () => {
  handler = cognigy;
  const r = await runCli(['--json', 'status'], { cwd: project('ffffffffffffffffffffffff', false), env });
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.stdout).error.code, 'project.not_found');
});

test('status: rejected key exits 1 with a hint and never prints the key', async () => {
  handler = cognigy;
  const r = await runCli(['status'], { cwd: project(), env: { CGY_DEV_API_KEY: 'wrong-key' } });
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /failed with 401/);
  assert.match(r.stderr, /Hint: The API key for environment 'dev' was rejected/);
  assert.ok(!r.stderr.includes('wrong-key') && !r.stdout.includes('wrong-key'));
});

test('status: missing key variable exits 1 before any request', async () => {
  handler = cognigy;
  const before = seen.length;
  const r = await runCli(['status'], { cwd: project(), env: {} });
  assert.equal(r.exitCode, 1);
  assert.match(r.stderr, /Missing environment variable for environment 'dev': CGY_DEV_API_KEY/);
  assert.equal(seen.length, before);
});

test('status: Agents API not offered (404) is reported, not an error', async () => {
  handler = (req, url) => (url.pathname === '/v1/agents' ? { status: 404, body: { detail: 'not found' } } : cognigy(req, url));
  const r = await runCli(['--json', 'status'], { cwd: project(), env });
  assert.equal(r.exitCode, 0);
  assert.equal(JSON.parse(r.stdout).agentsApi, 'unavailable');
});

test('git helpers keep the leading space of porcelain status lines', async () => {
  const { uncommittedPaths } = await import('../src/project/git.js');
  const dir = project();
  writeFileSync(join(dir, 'cognigy.yaml'), 'changed');
  assert.deepEqual(await uncommittedPaths(dir, ['.']), ['cognigy.yaml']);
});

test('status before the first commit names the branch', async () => {
  handler = cognigy;
  const dir = project(PROJECT_ID, false);
  git(dir, 'init', '-q', '-b', 'main');
  const r = await runCli(['status'], { cwd: dir, env });
  assert.match(r.stdout, /^Git {10}main, no commits yet, uncommitted changes$/m);
});
