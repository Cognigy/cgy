import { Writable } from 'node:stream';
import { run, type CommandRegistrar } from '../src/main.js';
import { commands } from '../src/commands/index.js';

export class Capture extends Writable {
  text = '';
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    this.text += chunk.toString();
    callback();
  }
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  tty?: boolean;
  registrars?: CommandRegistrar[];
}

/** Runs the CLI in-process and captures its output. */
export async function runCli(argv: string[], options: RunOptions = {}): Promise<CliResult> {
  const stdout = new Capture();
  const stderr = new Capture();
  const exitCode = await run(
    argv,
    { stdin: { isTTY: options.tty ?? false }, stdout, stderr, env: options.env ?? {}, cwd: options.cwd ?? process.cwd() },
    options.registrars ?? commands,
  );
  return { exitCode, stdout: stdout.text, stderr: stderr.text };
}
