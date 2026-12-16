import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError } from '../src/errors.js';
import { invalidPlaceholderNames, isPlaceholderOnly, placeholderNames, resolvePlaceholders } from '../src/project/placeholders.js';

test('finds placeholder names deeply, once each', () => {
  const value = { a: '${env:A}', b: ['x ${env:B} y', { c: '${env:A}' }], n: 3 };
  assert.deepEqual(placeholderNames(value), ['A', 'B']);
});

test('isPlaceholderOnly accepts exactly one placeholder', () => {
  assert.equal(isPlaceholderOnly('${env:CGY_DEV_API_KEY}'), true);
  assert.equal(isPlaceholderOnly('Bearer ${env:X}'), false);
  assert.equal(isPlaceholderOnly('sk-123'), false);
  assert.equal(isPlaceholderOnly('${env:bad-name}'), false);
});

test('reports invalid variable names', () => {
  assert.deepEqual(invalidPlaceholderNames({ a: '${env:ok_1}', b: '${env:not-ok}' }), ['not-ok']);
});

test('resolves placeholders deeply without changing other values', () => {
  const out = resolvePlaceholders({ url: 'https://${env:HOST}/v1', list: ['${env:HOST}'], n: 1, b: true }, { HOST: 'example.com' });
  assert.deepEqual(out, { url: 'https://example.com/v1', list: ['example.com'], n: 1, b: true });
});

test('reports all missing variables at once, and empty counts as missing', () => {
  assert.throws(
    () => resolvePlaceholders({ a: '${env:A}', b: '${env:B}', c: '${env:C}' }, { B: 'set', C: '' }),
    (e: unknown) => e instanceof ConfigError && e.code === 'config.missing_env' && JSON.stringify(e.details) === JSON.stringify({ missing: ['A', 'C'] }),
  );
});
