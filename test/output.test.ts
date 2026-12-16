import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError } from '../src/errors.js';
import { Output, isInteractive } from '../src/output.js';
import { Capture } from './helpers.js';

function make(mode: 'text' | 'json', verbose = false) {
  const stdout = new Capture();
  const stderr = new Capture();
  const output = new Output({ stdout, stderr }, { mode, verbose, interactive: false });
  return { output, stdout, stderr };
}

test('text mode: results on stdout, progress on stderr', () => {
  const { output, stdout, stderr } = make('text');
  output.info('working');
  output.result({ n: 1 }, (d) => `n = ${d.n}`);
  assert.equal(stdout.text, 'n = 1\n');
  assert.equal(stderr.text, 'working\n');
});

test('json mode: one JSON document on stdout when the command ends, with the warnings; warnings on stderr too', () => {
  const { output, stdout, stderr } = make('json');
  output.info('working');
  output.warn('careful');
  output.result({ n: 1 }, () => 'ignored');
  assert.equal(stdout.text, '', 'written when the command ends');
  output.flush();
  assert.deepEqual(JSON.parse(stdout.text), { n: 1, warnings: ['careful'] });
  assert.equal(stderr.text, 'Warning: careful\n');
});

test('json mode: an error after a result, or after partial progress, is one document with both', () => {
  const err = new ConfigError('still differs', { code: 'apply.not_converged' });
  const done = make('json');
  done.output.result({ imported: 2 }, () => '');
  done.output.error(err);
  done.output.flush();
  assert.deepEqual(JSON.parse(done.stdout.text), { error: { code: 'apply.not_converged', message: 'still differs' }, result: { imported: 2 }, warnings: [] });

  const midway = make('json');
  const progress = { imported: 0 };
  midway.output.partial(progress);
  progress.imported = 3;
  midway.output.warn('slow');
  midway.output.error(err);
  midway.output.flush();
  assert.deepEqual(JSON.parse(midway.stdout.text), { error: { code: 'apply.not_converged', message: 'still differs' }, result: { imported: 3 }, warnings: ['slow'] });

  // In text mode partial progress prints nothing: the progress messages said it.
  const text = make('text');
  text.output.partial(progress);
  text.output.flush();
  assert.equal(text.stdout.text, '');
});

test('errors: text on stderr with hint, JSON on stdout', () => {
  const err = new ConfigError('no cognigy.yaml', { code: 'config.missing', hint: 'run cgy init' });

  const text = make('text');
  text.output.error(err);
  assert.equal(text.stderr.text, 'Error: no cognigy.yaml\nHint: run cgy init\n');
  assert.equal(text.stdout.text, '');

  const json = make('json');
  json.output.error(err);
  json.output.flush();
  assert.deepEqual(JSON.parse(json.stdout.text), { error: { code: 'config.missing', message: 'no cognigy.yaml', hint: 'run cgy init' }, warnings: [] });
});

test('debug only with --verbose', () => {
  const quiet = make('text');
  quiet.output.debug('details');
  assert.equal(quiet.stderr.text, '');
  const loud = make('text', true);
  loud.output.debug('details');
  assert.equal(loud.stderr.text, 'details\n');
});

test('interactive only on a TTY outside CI', () => {
  assert.equal(isInteractive({ isTTY: true }, {}), true);
  assert.equal(isInteractive({ isTTY: true }, { CI: 'true' }), false);
  assert.equal(isInteractive({ isTTY: false }, {}), false);
  assert.equal(isInteractive({}, {}), false);
});
