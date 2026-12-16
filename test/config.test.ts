import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, UsageError } from '../src/errors.js';
import { findConfig, parseConfig, requiredVariables, resolveEnvironment, selectEnvironment } from '../src/project/config.js';

const VALID = `
version: 1
project: support
environments:
  dev:
    baseUrl: https://api-dev.example.com/
    projectRef: support-dev
    apiKey: \${env:CGY_DEV_API_KEY}
  prod:
    baseUrl: https://api.example.com
    projectRef: 5f8e3c2a1b4d6e7f8a9b0c1d
    apiKey: \${env:CGY_PROD_API_KEY}
    protected: true
overrides:
  prod:
    llms/main.yaml:
      model: main-model-prod
      apiVersion: \${env:LLM_API_VERSION}
`;

function issuesOf(text: string): string[] {
  try {
    parseConfig(text, '/x/cognigy.yaml');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    return (e.details?.issues as Array<{ path: string; message: string }>).map((i) => `${i.path}: ${i.message}`);
  }
  assert.fail('expected the config to be rejected');
}

test('parses a valid config', () => {
  const c = parseConfig(VALID, '/x/cognigy.yaml');
  assert.equal(c.project, 'support');
  assert.equal(c.root, '/x');
  assert.deepEqual(Object.keys(c.environments), ['dev', 'prod']);
  assert.equal(c.environments.prod?.protected, true);
  assert.equal(c.environments.dev?.protected, false);
  assert.deepEqual(c.overrides.prod?.['llms/main.yaml'], { model: 'main-model-prod', apiVersion: '${env:LLM_API_VERSION}' });
});

test('rejects a literal API key (R7: no secrets in git)', () => {
  const issues = issuesOf(VALID.replace('${env:CGY_DEV_API_KEY}', 'sk-live-123'));
  assert.ok(issues.some((i) => i.startsWith('environments.dev.apiKey: must be a placeholder')), issues.join('\n'));
});

test('reports every problem at once', () => {
  const issues = issuesOf(`
version: 2
project: ""
colour: blue
environments:
  Dev_1:
    baseUrl: ftp://x
    apiKey: \${env:K}
    region: eu
overrides:
  qa:
    /etc/passwd: {}
`);
  assert.deepEqual(issues, [
    'colour: unknown key (allowed: version, project, environments, overrides, pull, knowledge)',
    'version: must be 1',
    'project: must be a non-empty string',
    'environments.Dev_1: name must be lowercase letters, digits and hyphens, starting with a letter',
    'environments.Dev_1.region: unknown key (allowed: baseUrl, projectRef, apiKey, protected, release)',
    'environments.Dev_1.baseUrl: must be an http(s) URL',
    'environments.Dev_1.projectRef: is required (project ID or name)',
    "overrides.qa: unknown environment 'qa'",
    'overrides.qa./etc/passwd: must be a path inside the project',
  ]);
});

test('YAML syntax errors and duplicate keys are config errors with a line number', () => {
  const issues = issuesOf('version: 1\nproject: a\nproject: b\n');
  assert.match(issues[0] ?? '', /^line 3: /);
});

test('selectEnvironment: explicit, single default, and errors', () => {
  const c = parseConfig(VALID, '/x/cognigy.yaml');
  assert.equal(selectEnvironment(c, 'prod').name, 'prod');
  assert.throws(() => selectEnvironment(c, undefined), (e: unknown) => e instanceof UsageError && /dev, prod/.test(e.message));
  assert.throws(() => selectEnvironment(c, 'qa'), (e: unknown) => e instanceof UsageError && e.code === 'usage.unknown_env');
  const single = parseConfig(VALID.replace(/ {2}prod:[\s\S]*$/, ''), '/x/cognigy.yaml');
  assert.equal(selectEnvironment(single, undefined).name, 'dev');
});

test('resolveEnvironment fills placeholders and trims the base URL', () => {
  const c = parseConfig(VALID, '/x/cognigy.yaml');
  const env = resolveEnvironment(selectEnvironment(c, 'dev'), { CGY_DEV_API_KEY: 'secret' });
  assert.deepEqual(env, { name: 'dev', protected: false, release: { keep: 3 }, baseUrl: 'https://api-dev.example.com', projectRef: 'support-dev', apiKey: 'secret' });
  assert.throws(() => resolveEnvironment(selectEnvironment(c, 'dev'), {}), (e: unknown) => e instanceof ConfigError && e.code === 'config.missing_env');
});

test('requiredVariables includes override placeholders', () => {
  const c = parseConfig(VALID, '/x/cognigy.yaml');
  assert.deepEqual(requiredVariables(c, 'dev'), ['CGY_DEV_API_KEY']);
  assert.deepEqual(requiredVariables(c, 'prod'), ['CGY_PROD_API_KEY', 'LLM_API_VERSION']);
});

test('findConfig searches upwards and honours --config', () => {
  const root = mkdtempSync(join(tmpdir(), 'cgy-find-'));
  writeFileSync(join(root, 'cognigy.yaml'), VALID);
  const deep = join(root, 'agents', 'support');
  mkdirSync(deep, { recursive: true });
  assert.equal(findConfig(deep), join(root, 'cognigy.yaml'));
  assert.equal(findConfig('/', join(root, 'cognigy.yaml')), join(root, 'cognigy.yaml'));
  const empty = mkdtempSync(join(tmpdir(), 'cgy-none-'));
  assert.throws(() => findConfig(empty), (e: unknown) => e instanceof ConfigError && e.code === 'config.not_found');
});

test('release: candidate endpoints, never also customer endpoints', () => {
  const base = 'version: 1\nproject: a\nenvironments:\n  prod:\n    baseUrl: https://api.example.com\n    projectRef: p\n    apiKey: ${env:K}\n    release:\n';
  const ok = parseConfig(`${base}      endpoints: [Webchat]\n      candidate: [Webchat Test]\n`, '/x/cognigy.yaml');
  assert.deepEqual(ok.environments.prod?.release, { keep: 3, endpoints: ['Webchat'], candidate: ['Webchat Test'] });
  assert.deepEqual(issuesOf(`${base}      endpoints: [Webchat]\n      candidate: [Webchat]\n`), ['environments.prod.release.candidate: Webchat cannot be both a candidate and a customer endpoint']);
  assert.deepEqual(issuesOf(`${base}      candidate: []\n`), ['environments.prod.release.candidate: must be a list of endpoint names']);
});

test('pull.authors: true unless set to false', () => {
  assert.equal(parseConfig(VALID, '/x/cognigy.yaml').pull.authors, true);
  assert.equal(parseConfig(`${VALID}pull:\n  authors: false\n`, '/x/cognigy.yaml').pull.authors, false);
  assert.deepEqual(issuesOf(`${VALID}pull:\n  authors: maybe\n  who: x\n`), ['pull.who: unknown key (allowed: authors)', 'pull.authors: must be true or false']);
  assert.deepEqual(issuesOf(`${VALID}pull: yes\n`), ['pull: must be a mapping (allowed: authors)']);
});
