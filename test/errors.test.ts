import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CgyError, ConfigError, DriftError, ExitCode, UsageError, exitCodeFor } from '../src/errors.js';

test('exit codes match SPEC.md §7', () => {
  assert.deepEqual(ExitCode, { Ok: 0, Error: 1, Usage: 2, Drift: 3, ChangesPending: 4, TestsFailed: 5 });
});

test('typed errors carry their exit code', () => {
  assert.equal(new UsageError('x').exitCode, 2);
  assert.equal(new ConfigError('x').exitCode, 1);
  assert.equal(new DriftError('x').exitCode, 3);
  assert.equal(new CgyError('x', ExitCode.TestsFailed).exitCode, 5);
});

test('unknown errors map to exit code 1', () => {
  assert.equal(exitCodeFor(new Error('boom')), 1);
  assert.equal(exitCodeFor('a string'), 1);
  assert.equal(exitCodeFor(new DriftError('changed')), 3);
});

test('errors keep code, hint and details', () => {
  const e = new ConfigError('missing file', { code: 'config.missing', hint: 'run cgy init', details: { path: 'x' } });
  assert.equal(e.code, 'config.missing');
  assert.equal(e.hint, 'run cgy init');
  assert.deepEqual(e.details, { path: 'x' });
  assert.equal(e.name, 'ConfigError');
});
