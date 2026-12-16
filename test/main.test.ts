import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Command } from 'commander';
import { ConfigError, DriftError } from '../src/errors.js';
import { commands } from '../src/commands/index.js';
import { cliVersion, run, type CommandRegistrar } from '../src/main.js';
import { highlightIds, makeStyle, Output } from '../src/output.js';
import { renderPlanText } from '../src/project/plan.js';
import { Capture, runCli } from './helpers.js';

test('--version prints the package version and exits 0', async () => {
  const r = await runCli(['--version']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout.trim(), cliVersion());
  assert.match(cliVersion(), /^\d+\.\d+\.\d+/);
  // With --json, a document like every other output.
  const json = await runCli(['--json', '--version']);
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout), { version: cliVersion() });
  // After `--`, `--version` is an argument of the command, not the version flag.
  const arg = await runCli(['--json', 'add', 'skill', '--', '--version']);
  assert.equal(arg.exitCode, 2);
  assert.equal(JSON.parse(arg.stdout).error.code, 'usage');
});

test('--help exits 0', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /Usage: cgy/);
});

test('unknown option is a usage error: exit 2', async () => {
  const r = await runCli(['--nope']);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /^Error: unknown option '--nope'/);
  assert.match(r.stderr, /Hint: Run 'cgy --help'/);
});

test('a bare cgy is a usage error that says no command was given', async () => {
  const r = await runCli(['--json']);
  assert.equal(r.exitCode, 2);
  const doc = JSON.parse(r.stdout); // the help goes to stderr
  assert.equal(doc.error.message, 'No command given.');
});

test("a usage error in a subcommand points at that subcommand's help", async () => {
  const r = await runCli(['apply', '--discard-drif']);
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /Hint: Run 'cgy apply --help' for usage\./);
  // Option values are not taken for subcommand names.
  const nested = await runCli(['--env', 'dev', 'add', 'skill', 'X', '--nope']);
  assert.match(nested.stderr, /Hint: Run 'cgy add skill --help' for usage\./);
  // A global option between subcommands: its value is not a subcommand either.
  const between = await runCli(['add', '--env', 'dev', 'skill', 'X', '--nope']);
  assert.match(between.stderr, /Hint: Run 'cgy add skill --help' for usage\./);
});

test('each stream is coloured by its own terminal; usage errors from parsing too', async () => {
  const runWith = async (tty: { stdout: boolean; stderr: boolean }) => {
    const stdout = Object.assign(new Capture(), { isTTY: tty.stdout });
    const stderr = Object.assign(new Capture(), { isTTY: tty.stderr });
    await run(['aply'], { stdin: { isTTY: false }, stdout, stderr, env: {}, cwd: process.cwd() }, commands);
    return stderr.text;
  };
  const red = '\x1b[31mError:\x1b[39m ';
  // `cgy aply 2> err.log` on a terminal: the log is plain.
  assert.ok((await runWith({ stdout: true, stderr: false })).startsWith('Error: '));
  assert.ok((await runWith({ stdout: false, stderr: true })).startsWith(red));
  assert.ok((await runCli(['aply'], { env: { FORCE_COLOR: '1' } })).stderr.startsWith(red));
});

test('ids stand out: commit ids and cgy/ tags yellow, Cognigy ids dimmed; words, numbers and paths stay plain', () => {
  const y = (s: string) => `\x1b[33m${s}\x1b[39m`;
  assert.equal(highlightIds('Tagged 3f2c1ab as cgy/deployed/dev.'), `Tagged ${y('3f2c1ab')} as ${y('cgy/deployed/dev')}.`);
  assert.equal(highlightIds(`Project 5f8e3c2a1b4d6e7f8a9b0c1d at ${'a1'.repeat(20)}`), `Project \x1b[2m5f8e3c2a1b4d6e7f8a9b0c1d\x1b[22m at ${y('a1'.repeat(20))}`);
  for (const plain of ['defaced', '1234567', '3f2c1ab8', 'https://x/projects/5f8e3c2a1b4d6e7f8a9b0c1d', 'refs/tags/cgy/deployed/dev']) assert.equal(highlightIds(plain), plain);
});

test('plan marks are coloured with a colour style; Markdown results stay plain', () => {
  const plan = { creates: [{ resource: 'skills/a', files: [] }], updates: [], renames: [], deletes: [{ resource: 'tools/b', files: [] }], unchanged: 0 };
  const lines = renderPlanText(plan as never, 'Plan:', makeStyle(true)).split('\n');
  assert.ok(lines.includes('  \x1b[32m+\x1b[39m skills/a'));
  assert.ok(lines.includes('  \x1b[31m-\x1b[39m tools/b'));
  assert.ok(!renderPlanText(plan as never, 'Plan:').includes('\x1b'));

  const out = new Capture();
  const output = new Output({ stdout: out, stderr: new Capture() }, { mode: 'text', verbose: false, interactive: false, color: true });
  output.result({}, () => '| `3f2c1ab` |', { plain: true });
  output.result({}, () => 'Deployed 3f2c1ab');
  assert.equal(out.text, '| `3f2c1ab` |\nDeployed \x1b[33m3f2c1ab\x1b[39m\n');
});

test('Warning: and Error: are coloured when colours are on, plain otherwise', async () => {
  const { Output } = await import('../src/output.js');
  const capture = () => {
    let text = '';
    return { stream: { write: (s: string) => ((text += s), true) }, text: () => text };
  };
  for (const color of [true, false]) {
    const out = capture();
    const err = capture();
    const output = new Output({ stdout: out.stream, stderr: err.stream } as never, { mode: 'text', verbose: false, interactive: false, color });
    output.warn('careful');
    output.error(new ConfigError('broken'));
    const yellow = color ? '\x1b[33mWarning:\x1b[39m' : 'Warning:';
    const red = color ? '\x1b[31mError:\x1b[39m' : 'Error:';
    assert.match(err.text(), new RegExp(`^${yellow.replace(/\[/g, '\\[')} careful\n${red.replace(/\[/g, '\\[')} broken`));
  }
});

test('usage error with --json is reported as JSON on stdout', async () => {
  const r = await runCli(['--json', '--nope']);
  assert.equal(r.exitCode, 2);
  assert.equal(JSON.parse(r.stdout).error.code, 'usage');
  assert.equal(r.stderr, '');
});

// A throwaway command to check how command errors map to exit codes.
const probe: CommandRegistrar = (program: Command, context) => {
  program.command('probe <kind>').action((kind: string) => {
    const { output, options } = context();
    if (kind === 'config') throw new ConfigError('bad config', { hint: 'fix it' });
    if (kind === 'drift') throw new DriftError('changed outside git');
    if (kind === 'crash') throw new Error('unexpected');
    output.result({ ok: true, env: options.env ?? null }, (d) => `ok ${d.env}`);
  });
};

test('command errors map to their exit codes', async () => {
  assert.equal((await runCli(['probe', 'config'], { registrars: [probe] })).exitCode, 1);
  assert.equal((await runCli(['probe', 'drift'], { registrars: [probe] })).exitCode, 3);
  assert.equal((await runCli(['probe', 'crash'], { registrars: [probe] })).exitCode, 1);
});

test('global options reach commands; CGY_ENV is the default environment', async () => {
  const fromFlag = await runCli(['--json', '--env', 'prod', 'probe', 'ok'], { registrars: [probe] });
  assert.deepEqual(JSON.parse(fromFlag.stdout), { ok: true, env: 'prod', warnings: [] });
  const fromEnv = await runCli(['probe', 'ok'], { registrars: [probe], env: { CGY_ENV: 'staging' } });
  assert.equal(fromEnv.stdout, 'ok staging\n');
});

test('the built binary sets the process exit code', () => {
  const bin = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const ok = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), cliVersion());
  const bad = spawnSync(process.execPath, [bin, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});
