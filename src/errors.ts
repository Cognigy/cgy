/** Exit codes, see SPEC.md §7. */
export const ExitCode = {
  Ok: 0,
  Error: 1,
  Usage: 2,
  Drift: 3,
  ChangesPending: 4,
  TestsFailed: 5,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export interface CgyErrorOptions {
  /** Short machine-readable code, e.g. "config.missing". */
  code?: string;
  /** One-line suggestion for the user. */
  hint?: string;
  /** Extra structured data, included in --json output. */
  details?: Record<string, unknown>;
  cause?: unknown;
  /** Only sets the exit code; nothing is printed (e.g. "plan has changes"). */
  silent?: boolean;
}

/** Base class for every error the CLI reports. Library code throws these; only the entry point exits. */
export class CgyError extends Error {
  readonly exitCode: ExitCode;
  readonly code: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  readonly silent: boolean;

  constructor(message: string, exitCode: ExitCode = ExitCode.Error, options: CgyErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.exitCode = exitCode;
    this.code = options.code ?? 'error';
    this.hint = options.hint;
    this.details = options.details;
    this.silent = options.silent ?? false;
  }
}

/** Wrong command, flag or argument. */
export class UsageError extends CgyError {
  constructor(message: string, options: CgyErrorOptions = {}) {
    super(message, ExitCode.Usage, { code: 'usage', ...options });
  }
}

/** Problem with cognigy.yaml, the environment or resource files. */
export class ConfigError extends CgyError {
  constructor(message: string, options: CgyErrorOptions = {}) {
    super(message, ExitCode.Error, { code: 'config', ...options });
  }
}

/** The environment changed outside git (SPEC.md R15). */
export class DriftError extends CgyError {
  constructor(message: string, options: CgyErrorOptions = {}) {
    super(message, ExitCode.Drift, { code: 'drift', ...options });
  }
}

/** Anything that is not a CgyError is an unexpected failure: exit 1. */
export function exitCodeFor(error: unknown): ExitCode {
  return error instanceof CgyError ? error.exitCode : ExitCode.Error;
}
