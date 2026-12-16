import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { CgyError, ExitCode, UsageError, exitCodeFor } from './errors.js';
import { Output, colorEnabled, isInteractive, type Streams } from './output.js';

export interface RunEnvironment extends Streams {
  stdin: { isTTY?: boolean };
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** Global options available to every command (SPEC.md §7). */
export interface GlobalOptions {
  env?: string;
  json: boolean;
  yes: boolean;
  verbose: boolean;
  config?: string;
}

/** What every command receives. */
export interface CommandContext {
  options: GlobalOptions;
  output: Output;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export type CommandRegistrar = (program: Command, context: () => CommandContext) => void;

/** The CLI's own version, from the nearest package.json named @cognigy/cgy above this module. */
export function cliVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@cognigy/cgy' && pkg.version) return pkg.version;
    } catch {
      // keep looking upwards
    }
    const parent = dirname(dir);
    if (parent === dir) return '0.0.0-unknown';
    dir = parent;
  }
}

/**
 * Runs the CLI and returns the exit code. Never calls process.exit, so it can
 * be tested in-process.
 */
export async function run(argv: string[], environment: RunEnvironment, registrars: CommandRegistrar[] = []): Promise<ExitCode> {
  // Flags before `--` only: after it, `--json` is an argument of the command.
  const flags = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const jsonRequested = flags.includes('--json');
  // Each stream is coloured when it is a terminal: `cgy plan 2> err.log` writes a plain log.
  const color = {
    stdout: colorEnabled(environment.stdout as { isTTY?: boolean }, environment.env),
    stderr: colorEnabled(environment.stderr as { isTTY?: boolean }, environment.env),
  };
  // Usage errors from parsing are reported through this one, before a command runs.
  let output = new Output(environment, {
    mode: jsonRequested ? 'json' : 'text',
    verbose: flags.includes('--verbose'),
    interactive: isInteractive(environment.stdin, environment.env),
    color,
  });

  const program = new Command()
    .name('cgy')
    .description('NiCE Cognigy CLI: keep a NiCE Cognigy project in git and deploy it from CI/CD.')
    .version(cliVersion(), '-V, --version')
    .option('-e, --env <name>', 'environment from cognigy.yaml (default: $CGY_ENV)')
    .option('--json', 'machine-readable output on stdout', false)
    .option('-y, --yes', 'skip confirmation prompts', false)
    .option('--verbose', 'more detail, including stack traces', false)
    .option('-c, --config <path>', 'path to cognigy.yaml')
    .showHelpAfterError(false)
    .exitOverride()
    .configureOutput({
      // With --json, Commander's version text is held back: the version is printed as a document below.
      writeOut: (text) => {
        if (!(jsonRequested && text === `${cliVersion()}\n`)) environment.stdout.write(text);
      },
      writeErr: (text) => {
        // Commander's own usage errors are reported through Output instead.
        if (!text.startsWith('error:')) environment.stderr.write(text);
      },
    });

  const context = (): CommandContext => {
    const opts = program.opts<GlobalOptions>();
    output = new Output(environment, {
      mode: opts.json ? 'json' : 'text',
      verbose: opts.verbose,
      interactive: isInteractive(environment.stdin, environment.env),
      color,
    });
    return {
      options: { ...opts, env: opts.env ?? environment.env.CGY_ENV },
      output,
      env: environment.env,
      cwd: environment.cwd,
    };
  };

  for (const register of registrars) register(program, context);

  let code: ExitCode;
  try {
    await program.parseAsync(argv, { from: 'user' });
    code = ExitCode.Ok;
  } catch (error) {
    if (error instanceof CommanderError) {
      // --help and --version end here with exit code 0. With --json the version is a document like every other output;
      // help stays text (SPEC.md §7).
      if (error.code === 'commander.version' && jsonRequested) environment.stdout.write(`${JSON.stringify({ version: cliVersion() }, null, 2)}\n`);
      if (error.exitCode === 0) return ExitCode.Ok;
      // A bare `cgy`: Commander shows the help and exits 1 with the message '(outputHelp)'.
      const message = error.code === 'commander.help' ? 'No command given.' : error.message.replace(/^error: /, '');
      output.error(new UsageError(message, { hint: `Run '${helpCommand(program, argv)}' for usage.` }));
      code = ExitCode.Usage;
    } else {
      if (!(error instanceof CgyError && error.silent)) output.error(error);
      code = exitCodeFor(error);
    }
  }
  // With --json: the one document of the run, result or error, with the warnings. One that cannot be written is an error.
  return output.flush() ? code : ExitCode.Error;
}

/** The help of the command a usage error is about: `cgy add skill --help`, or `cgy --help`. */
function helpCommand(program: Command, argv: string[]): string {
  const path: string[] = [];
  let at = program;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith('-')) {
      // Skip the value of an option that takes one (`--env dev`), unless given as `--env=dev`. Options of the
      // commands above count too: `cgy add --env dev skill x` has the global `--env` after `add`.
      const option = ancestry(at)
        .flatMap((c) => c.options)
        .find((o) => o.long === token || o.short === token);
      if (option && (option.required || option.optional)) i++;
      continue;
    }
    const sub = at.commands.find((c) => c.name() === token || c.aliases().includes(token));
    if (!sub) break;
    path.push(sub.name());
    at = sub;
  }
  return ['cgy', ...path, '--help'].join(' ');
}

/** The command and the commands above it. */
function ancestry(command: Command): Command[] {
  const chain: Command[] = [];
  for (let c: Command | null = command; c; c = c.parent) chain.push(c);
  return chain;
}
