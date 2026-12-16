import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient, ApiError, isObjectId } from '../src/api/client.js';
import { listAll } from '../src/api/list.js';
import { CgyError } from '../src/errors.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** A fake fetch that returns queued responses and records the calls. */
function fakeFetch(responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const fn = (async (input: URL | string, init: RequestInit = {}) => {
    calls.push({ url: String(input), method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    const next = responses.shift();
    if (!next) throw new Error('no more fake responses');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(responses: Array<Response | Error>, extra: Partial<ConstructorParameters<typeof ApiClient>[0]> = {}) {
  const f = fakeFetch(responses);
  const sleeps: number[] = [];
  const api = new ApiClient({
    baseUrl: 'https://api-trial.example.com/ignored/path',
    apiKey: 'secret-key',
    environment: 'dev',
    fetch: f.fn,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { api, calls: f.calls, sleeps };
}

test('builds URLs for the three API bases from the origin, with the key as a header', async () => {
  const { api, calls } = client([json(200, {}), json(200, {}), json(200, {})]);
  await api.get('core', '/projects/abc', { limit: 1, skip: undefined });
  await api.get('agents', '/agents', { projectId: 'p' });
  await api.get('testing', '/simulations');
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://api-trial.example.com/new/v2.0/projects/abc?limit=1', 'https://api-trial.example.com/v1/agents?projectId=p', 'https://api-trial.example.com/testing/simulations'],
  );
  assert.equal(calls[0]?.headers['X-API-Key'], 'secret-key');
});

test('sends JSON bodies', async () => {
  const { api, calls } = client([json(201, { _id: 'x' })]);
  const out = await api.post<{ _id: string }>('core', '/flows', { name: 'a' });
  assert.equal(out._id, 'x');
  assert.equal(calls[0]?.body, '{"name":"a"}');
  assert.equal(calls[0]?.headers['Content-Type'], 'application/json');
});

test('empty success bodies (204) return undefined', async () => {
  const { api } = client([new Response(null, { status: 204 })]);
  assert.equal(await api.patch('core', '/x', {}), undefined);
});

test('retries 503 on GET with exponential backoff', async () => {
  const { api, calls, sleeps } = client([json(503, {}), json(503, {}), json(200, { ok: true })]);
  assert.deepEqual(await api.get('core', '/x'), { ok: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1000]);
});

test('honours Retry-After on 429, capped by maxDelayMs', async () => {
  const { api, sleeps } = client([json(429, {}, { 'retry-after': '2' }), json(429, {}, { 'retry-after': '120' }), json(200, {})], { maxDelayMs: 5000 });
  await api.get('core', '/x');
  assert.deepEqual(sleeps, [2000, 5000]);
});

test('POST is retried on 429 but not on 503 (it may have been processed)', async () => {
  const limited = client([json(429, {}), json(201, {})]);
  await limited.api.post('core', '/x', {});
  assert.equal(limited.calls.length, 2);

  const gateway = client([json(503, { detail: 'upstream' })]);
  await assert.rejects(gateway.api.post('core', '/x', {}), (e: unknown) => e instanceof ApiError && e.status === 503);
  assert.equal(gateway.calls.length, 1);
});

test('gives up after maxAttempts', async () => {
  const { api, calls } = client([json(503, {}), json(503, {}), json(503, { detail: 'still down' })], { maxAttempts: 3 });
  await assert.rejects(api.get('core', '/x'), /failed with 503: still down/);
  assert.equal(calls.length, 3);
});

test('network errors are retried for GET, then reported with exit code 1', async () => {
  const { api, calls } = client([new TypeError('fetch failed'), new TypeError('fetch failed')], { maxAttempts: 2 });
  await assert.rejects(api.get('core', '/x'), (e: unknown) => e instanceof ApiError && e.status === 0 && e.exitCode === 1 && e.code === 'api.network');
  assert.equal(calls.length, 2);
});

test('401 explains which environment key was rejected; the key never appears in errors', async () => {
  const { api } = client([json(401, { detail: 'invalid api key', traceId: 'api--1' })]);
  await assert.rejects(api.get('core', '/projects', { filter: 'secret-key' }), (e: unknown) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.code, 'api.401');
    assert.equal(e.traceId, 'api--1');
    assert.match(e.hint ?? '', /environment 'dev' was rejected/);
    const all = JSON.stringify({ message: e.message, hint: e.hint, details: e.details });
    assert.ok(!all.includes('secret-key'), all);
    return true;
  });
});

test('error detail falls back through detail, message, error, title and raw text', async () => {
  const { api } = client([new Response('plain failure', { status: 500 })]);
  await assert.rejects(api.get('core', '/x'), /failed with 500: plain failure/);
});

test('isObjectId', () => {
  assert.equal(isObjectId('5f8e3c2a1b4d6e7f8a9b0c1d'), true);
  assert.equal(isObjectId('support-dev'), false);
  assert.equal(isObjectId('6B0AFB4DEEF87FB6D73FBF29'), false);
});

// --- the Cognigy REST client, sent through ApiClient ---------------------------------

test('REST client calls go through ApiClient: our header, no other auth header', async () => {
  const { api, calls } = client([json(200, { _id: 'p1', name: 'Acme' })]);
  const project = await api.cognigy.readProject({ projectId: 'p1' });
  assert.equal(project.name, 'Acme');
  assert.equal(calls[0]?.url, 'https://api-trial.example.com/v2.0/projects/p1');
  const headers = Object.fromEntries(Object.entries(calls[0]?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(headers['x-api-key'], 'secret-key');
  assert.equal(headers.authorization, undefined);
});

test('REST client: GET is retried on 503, POST is not', async () => {
  const get = client([json(503, {}), json(200, { items: [], total: 0 })]);
  await get.api.cognigy.indexAgents({ projectId: 'p', limit: 1 });
  assert.equal(get.calls.length, 2);
  assert.match(get.calls[0]?.url ?? '', /\/v1\/agents\?/);

  const post = client([json(503, { detail: 'upstream' })]);
  await assert.rejects(post.api.cognigy.createProject({ name: 'x', locale: 'en-US', color: 'grey' } as never), (e: unknown) => e instanceof ApiError && e.status === 503);
  assert.equal(post.calls.length, 1);
  assert.equal(post.calls[0]?.body, JSON.stringify({ name: 'x', locale: 'en-US', color: 'grey' }));
});

test('REST client errors are our ApiError, with hint and without the key', async () => {
  const { api } = client([json(401, { detail: 'Unable to authenticate via api key', traceId: 'api--9' })]);
  await assert.rejects(api.cognigy.readProject({ projectId: 'p1' }), (e: unknown) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.path, '/v2.0/projects/p1');
    assert.equal(e.traceId, 'api--9');
    assert.match(e.hint ?? '', /rejected/);
    assert.ok(!e.message.includes('secret-key'));
    return true;
  });
});

test('adapter sends multipart bodies from the form-data package as-is', async () => {
  const { api, calls } = client([json(201, { _id: 'task' })]);
  const { FetchAdapter } = await import('../src/api/adapter.js');
  const form = { getHeaders: () => ({ 'content-type': 'multipart/form-data; boundary=xyz' }), getBuffer: () => Buffer.from('--xyz--') };
  await new FetchAdapter(api).request({ url: '/v2.0/packages/upload', method: 'POST', data: form, headers: { 'Content-Type': 'application/json' } });
  const headers = Object.fromEntries(Object.entries(calls[0]?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(headers['content-type'], 'multipart/form-data; boundary=xyz');
  assert.equal(String(calls[0]?.body), '--xyz--');
});

test('never sends the key to another host', async () => {
  const { api, calls } = client([]);
  await assert.rejects(api.send('GET', 'https://evil.example.com/v2.0/projects'), (e: unknown) => e instanceof CgyError && e.code === 'api.foreign_host');
  assert.equal(calls.length, 0);
});

test('listAll follows nextCursor until the list ends', async () => {
  const { api, calls } = client([json(200, { items: [{ n: 1 }, { n: 2 }], nextCursor: 'c1' }), json(200, { items: [{ n: 3 }], nextCursor: null })]);
  assert.deepEqual(await listAll<{ n: number }>(api, 'core', '/flows', { projectId: 'p' }), [{ n: 1 }, { n: 2 }, { n: 3 }]);
  assert.equal(calls.length, 2);
  assert.match(calls[0]?.url ?? '', /limit=100/);
  assert.match(calls[1]?.url ?? '', /next=c1/);
});
