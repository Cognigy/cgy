import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { CI_PROVIDERS, ciFiles } from '../src/project/ci-templates.js';
import { cliVersion } from '../src/version.js';
import { runCli } from './helpers.js';

const INIT = ['init', '--base-url', 'https://api-trial.cognigy.ai', '--project-ref', 'support'];
const run = promisify(execFile);
const GLOBAL = new Set(['--env', '--json', '--yes', '--verbose', '--config']);

test('pipeline templates are valid YAML', () => {
  for (const provider of CI_PROVIDERS) {
    for (const [path, text] of Object.entries(ciFiles(provider, '0.1.0'))) assert.doesNotThrow(() => parse(text), path);
  }
});

test('every cgy command in the templates exists, with every flag it uses', async () => {
  const calls = new Map<string, Set<string>>();
  for (const provider of CI_PROVIDERS) {
    for (const text of Object.values(ciFiles(provider, '0.1.0'))) {
      // Commands run by the pipeline: not comments, descriptions or messages.
      const lines = text.split('\n').filter((l) => !/^\s*#|description:|echo /.test(l));
      for (const m of lines.join('\n').matchAll(/\bcgy ([a-z]+)((?: [^\n;|>]*)?)/g)) {
        const command = m[1] as string;
        const flags = calls.get(command) ?? new Set<string>();
        for (const f of (m[2] ?? '').matchAll(/(?:^|\s|\{)(--[a-z-]+)/g)) flags.add(f[1] as string);
        calls.set(command, flags);
      }
    }
  }
  assert.deepEqual([...calls.keys()].sort(), ['apply', 'plan', 'release', 'rollback', 'test', 'validate']);
  for (const [command, flags] of calls) {
    const help = (await runCli([command, '--help'])).stdout;
    for (const flag of flags) assert.ok(GLOBAL.has(flag) || help.includes(flag), `cgy ${command} has no ${flag}`);
  }
});

test('templates: exact version, no install scripts, pinned actions, least secrets for plans, no token in a URL', () => {
  const github = ciFiles('github', '0.1.0');
  const gitlab = ciFiles('gitlab', '0.1.0')['.gitlab-ci.yml'] as string;
  for (const text of [...Object.values(github), gitlab]) {
    for (const install of text.match(/npm install[^\n]*/g) ?? []) {
      assert.match(install, /--ignore-scripts/);
      assert.match(install, /@cognigy\/cgy@(\$CGY_VERSION|\$\{CGY_VERSION:-0\.1\.0\})"/);
    }
    for (const uses of text.match(/uses: \S+/g) ?? []) assert.match(uses, /@[0-9a-f]{40}$/, uses);
  }
  for (const [path, text] of Object.entries(github)) {
    assert.match(text, /CGY_VERSION: \$\{\{ vars\.CGY_VERSION \|\| '0\.1\.0' \}\}/, path);
    // cgy is installed before the branch is checked out, outside it.
    assert.ok(text.indexOf('Install cgy') < text.indexOf('actions/checkout'), path);
    assert.match(text, /working-directory: \$\{\{ runner\.temp \}\}/, path);
  }
  const plan = github['.github/workflows/cognigy-plan.yml'] as string;
  assert.match(plan, /environment: staging-plan$/m);
  assert.match(plan, /persist-credentials: false/);
  // Full ref names: git takes a tag named origin/<branch> over the branch.
  assert.match(plan, /cgy plan --env staging --trusted-ref "refs\/remotes\/origin\/\$BASE_REF"/);
  assert.doesNotMatch(github['.github/workflows/cognigy-deploy.yml'] as string, /persist-credentials: false/); // it pushes tags
  assert.match(gitlab, /environment: \{ name: staging-plan, action: prepare \}/);
  assert.match(gitlab, /--trusted-ref "refs\/remotes\/origin\/\$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"/);
  assert.doesNotMatch(gitlab, /oauth2:\$|:\$\{?CGY_GIT_PUSH_TOKEN\}?@/);
  assert.match(gitlab, /credential\.helper=/);
});

test("the templates pin each action at the commit this repository's workflows use", () => {
  // Dependabot bumps .github/workflows, not the copies in ci-templates.ts: this keeps them in step.
  const workflows = join(fileURLToPath(new URL('../..', import.meta.url)), '.github', 'workflows');
  const used = new Map<string, string[]>();
  for (const file of readdirSync(workflows)) {
    for (const m of readFileSync(join(workflows, file), 'utf8').matchAll(/uses: ([\w.-]+\/[\w.-]+)@(\S+)(?: # (\S+))?/g)) {
      used.set(m[1] as string, [...(used.get(m[1] as string) ?? []), `${m[2]} ${m[3] ?? ''}`.trim()]);
    }
  }
  for (const text of Object.values(ciFiles('github', '0.1.0'))) {
    for (const m of text.matchAll(/uses: ([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) # (\S+)/g)) {
      const pins = used.get(m[1] as string) ?? [];
      assert.ok(pins.length > 0, `${m[1]} is not in .github/workflows, so Dependabot does not watch it`);
      // A workflow still pinned by tag has no commit to compare with.
      for (const pin of pins.filter((p) => /^[0-9a-f]{40} /.test(p))) {
        assert.equal(`${m[2]} ${m[3]}`, pin, `${m[1]}: ci-templates.ts and .github/workflows pin different commits`);
      }
    }
  }
});

test('GitLab tag push: the push token, also with the URL rewrite and credential helper of the runner', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const auth = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
    // No password yet (git first tries the user of the URL alone): ask for one, as GitLab does.
    if (!/^[^:]+:.+/.test(auth)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="gitlab"' }).end();
      return;
    }
    seen.push(auth);
    res.writeHead(403).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'cgy-push-'));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'no-global'), GIT_TERMINAL_PROMPT: '0' };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'a');
    git('tag', 'cgy/deployed/staging');
    // What GitLab Runner sets up in a clone: the job token through a URL rewrite and a credential helper.
    git('config', `url.${serverUrl.replace('://', '://gitlab-ci-token:job-token@')}/.insteadOf`, `${serverUrl}/`);
    git('config', 'credential.helper', '!f() { echo username=gitlab-ci-token; echo password=job-token; }; f');

    const script = ['TAG=cgy/deployed/staging', ...(parse(ciFiles('gitlab', '0.1.0')['.gitlab-ci.yml'] as string)['.push-tag'] as string[])].join('\n');
    await run('sh', ['-c', script], { cwd: dir, env: { ...env, CI_SERVER_URL: serverUrl, CI_PROJECT_PATH: 'group/project', CGY_GIT_PUSH_TOKEN: 'push-token' } }).catch(() => undefined);
    assert.ok(seen.length > 0, 'git asked the server');
    assert.deepEqual([...new Set(seen)], ['oauth2:push-token']);
  } finally {
    server.close();
  }
});

test('init --ci github writes the workflows; existing files are kept unless --force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cgy-ci-'));
  const r = await runCli(['--json', ...INIT, '--ci', 'github'], { cwd: dir });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).ci.written, ['.github/workflows/cognigy-plan.yml', '.github/workflows/cognigy-deploy.yml', '.github/workflows/cognigy-rollback.yml']);
  assert.match(readFileSync(join(dir, '.github/workflows/cognigy-deploy.yml'), 'utf8'), /cgy test --env prod --candidate/);
  // The version that wrote the pipeline is the one it installs.
  assert.match(readFileSync(join(dir, '.github/workflows/cognigy-deploy.yml'), 'utf8'), new RegExp(`vars\\.CGY_VERSION \\|\\| '${cliVersion().replace(/\./g, '\\.')}'`));
  // One queue per environment, not one for the workflow: a waiting production approval must not hold back staging.
  const deploy = readFileSync(join(dir, '.github/workflows/cognigy-deploy.yml'), 'utf8');
  assert.doesNotMatch(deploy, /^concurrency:/m);
  assert.deepEqual(deploy.match(/group: cognigy-\w+/g), ['group: cognigy-staging', 'group: cognigy-production', 'group: cognigy-production']);
  assert.match(readFileSync(join(dir, '.github/workflows/cognigy-rollback.yml'), 'utf8'), /group: cognigy-\$\{\{ inputs\.environment == 'prod' && 'production' \|\| 'staging' \}\}/);

  // In a project that has cognigy.yaml: only the pipeline files.
  writeFileSync(join(dir, '.github/workflows/cognigy-plan.yml'), 'mine');
  const again = JSON.parse((await runCli(['--json', 'init', '--ci', 'github'], { cwd: dir })).stdout);
  assert.deepEqual(again.ci.kept, ['.github/workflows/cognigy-plan.yml', '.github/workflows/cognigy-deploy.yml', '.github/workflows/cognigy-rollback.yml']);
  assert.equal(readFileSync(join(dir, '.github/workflows/cognigy-plan.yml'), 'utf8'), 'mine');
  await runCli(['--json', 'init', '--ci', 'github', '--force'], { cwd: dir });
  assert.notEqual(readFileSync(join(dir, '.github/workflows/cognigy-plan.yml'), 'utf8'), 'mine');

  assert.equal((await runCli(['--json', 'init', '--ci', 'gitlab'], { cwd: dir })).exitCode, 0);
  assert.ok(existsSync(join(dir, '.gitlab-ci.yml')));
  assert.equal((await runCli(['--json', 'init', '--ci', 'jenkins'], { cwd: dir })).exitCode, 2);
});
