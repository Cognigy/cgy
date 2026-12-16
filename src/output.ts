import { CgyError } from './errors.js';

export type OutputMode = 'text' | 'json';

export interface Streams {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface OutputOptions {
  mode: OutputMode;
  verbose: boolean;
  interactive: boolean;
  /**
   * ANSI colours (see colorEnabled), per stream: stdout's for results, stderr's for progress, warnings and
   * errors. `true` for both. Default: off.
   */
  color?: boolean | { stdout: boolean; stderr: boolean };
}

/** Status marks for check results: ✔ passed, ⚠ warning, ✖ failed, ℹ information. */
export interface Style {
  ok(text: string): string;
  warn(text: string): string;
  fail(text: string): string;
  info(text: string): string;
  /** A plan line's mark: `+` green, `~` yellow, `>` cyan, `-` red. */
  mark(sign: string): string;
}

export function makeStyle(color: boolean): Style {
  const paint = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[39m` : s);
  return {
    ok: (text) => `${paint(32, '✔')} ${text}`,
    warn: (text) => `${paint(33, '⚠')} ${text}`,
    fail: (text) => `${paint(31, '✖')} ${text}`,
    info: (text) => `${paint(36, 'ℹ')} ${text}`,
    mark: (sign) => paint(({ '+': 32, '~': 33, '>': 36, '-': 31 } as Record<string, number>)[sign] ?? 39, sign),
  };
}

/**
 * Ids in a line of text, coloured so they stand out from the words: commit ids (7 or 40 hex characters with
 * a digit and a letter) and `cgy/…` tags in yellow, like `git log`; Cognigy ids (24 hex) dimmed, there for
 * reference. Ids inside a path or URL (after a `/`) are left alone. Text mode with colours on only: JSON and
 * log files stay plain.
 */
export function highlightIds(text: string): string {
  return text.replace(/(?<![\w/.-])(?:cgy\/[\w./-]*\w|[0-9a-f]{40}|[0-9a-f]{24}|[0-9a-f]{7})(?![\w-])/g, (id) => {
    if (id.startsWith('cgy/')) return `\x1b[33m${id}\x1b[39m`;
    if (!/[0-9]/.test(id) || !/[a-f]/.test(id)) return id;
    return id.length === 24 ? `\x1b[2m${id}\x1b[22m` : `\x1b[33m${id}\x1b[39m`;
  });
}

/** Colours on a terminal; off with NO_COLOR; on with FORCE_COLOR (https://no-color.org). */
export function colorEnabled(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv): boolean {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  return Boolean(stream.isTTY);
}

/**
 * All terminal output goes through here (SPEC.md §7, R6).
 *
 * - Results go to stdout: rendered text, or with --json exactly one JSON
 *   document per run, written when the command ends (`flush`): the result
 *   with `warnings`, or `{ error, result?, warnings }`.
 * - Progress goes to stderr in text mode; warnings go to stderr in both
 *   modes, so stdout stays parseable and a CI log still shows them.
 */
export class Output {
  readonly style: Style;
  /** Warnings of this run, for the JSON document. */
  private readonly warnings: string[] = [];
  /** The result so far (`partial`) or the final one (`result`), for the JSON document. */
  private pending: { data: object } | undefined;
  private failure: ErrorReport | undefined;
  /** ANSI colours on stdout (results) and stderr (progress, warnings, errors). */
  private readonly color: { stdout: boolean; stderr: boolean };

  constructor(
    private readonly streams: Streams,
    readonly options: OutputOptions,
  ) {
    const color = typeof options.color === 'object' ? options.color : { stdout: Boolean(options.color), stderr: Boolean(options.color) };
    // Results on stdout are coloured in text mode only: with --json stdout is the document.
    this.color = { stdout: color.stdout && options.mode === 'text', stderr: color.stderr };
    this.style = makeStyle(this.color.stdout);
  }

  /** `label` in yellow (33) or red (31) when stderr's colours are on. */
  private paint(code: number, label: string): string {
    return this.color.stderr ? `\x1b[${code}m${label}\x1b[39m` : label;
  }

  private out(text: string): void {
    this.streams.stdout.write(this.color.stdout ? highlightIds(text) : text);
  }

  private err(text: string): void {
    this.streams.stderr.write(this.color.stderr ? highlightIds(text) : text);
  }

  get json(): boolean {
    return this.options.mode === 'json';
  }

  /** Progress or status message for humans. Silent in JSON mode. */
  info(message: string): void {
    if (!this.json) this.err(`${message}\n`);
  }

  /**
   * Text for the reader that belongs with the result, such as the plan an apply is about to make: stdout in
   * text mode (so `cgy apply > log` keeps it), nothing with --json (the result or error has it).
   */
  print(message: string): void {
    if (!this.json) this.out(`${message}\n`);
  }

  /** Only shown with --verbose (text mode). */
  debug(message: string): void {
    if (this.options.verbose && !this.json) this.err(`${message}\n`);
  }

  /** On stderr in both modes; with --json also in the document's `warnings`. */
  warn(message: string): void {
    this.err(`${this.paint(33, 'Warning:')} ${message}\n`);
    if (this.json) this.warnings.push(message);
  }

  /**
   * The command's result. In JSON mode `data` goes into the document; otherwise `render(data)` is printed.
   * `plain`: text that is pasted elsewhere (Markdown for a PR comment), never coloured.
   */
  result<T extends object>(data: T, render: (data: T) => string, options: { plain?: boolean } = {}): void {
    if (this.json) {
      this.pending = { data };
    } else {
      const text = render(data);
      const line = text.endsWith('\n') ? text : `${text}\n`;
      if (text) {
        if (options.plain) this.streams.stdout.write(line);
        else this.out(line);
      }
    }
  }

  /**
   * What a command has done so far, kept up to date by the command (the object is serialized at the end).
   * With --json it is the document's `result` when the command fails before `result`. Nothing in text mode:
   * the progress messages said it.
   */
  partial(data: object): void {
    if (this.json) this.pending = { data };
  }

  error(error: unknown): void {
    const err = toErrorReport(error, this.options.verbose);
    if (this.json) {
      this.failure = err;
      return;
    }
    this.err(`${this.paint(31, 'Error:')} ${err.message}\n`);
    if (err.hint) this.err(`Hint: ${err.hint}\n`);
    if (err.stack) this.streams.stderr.write(`${err.stack}\n`);
  }

  /**
   * Writes the JSON document of the run (JSON mode; nothing to write: nothing). Called once, when the command ends.
   * False when the document could not be serialized: an error document is written instead.
   */
  flush(): boolean {
    if (!this.json) return true;
    let doc: Record<string, unknown> | undefined;
    if (this.failure) doc = { error: this.failure, ...(this.pending ? { result: this.pending.data } : {}), warnings: this.warnings };
    else if (this.pending) doc = { ...this.pending.data, warnings: this.warnings };
    if (!doc) return true;
    let text: string;
    try {
      text = JSON.stringify(doc, null, 2);
    } catch (error) {
      const message = `The result could not be written as JSON: ${error instanceof Error ? error.message : String(error)}`;
      this.streams.stdout.write(`${JSON.stringify({ error: { code: 'output.unserializable', message }, warnings: this.warnings }, null, 2)}\n`);
      return false;
    }
    this.streams.stdout.write(`${text}\n`);
    return true;
  }
}

interface ErrorReport {
  code: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
  stack?: string;
}

function toErrorReport(error: unknown, verbose: boolean): ErrorReport {
  if (error instanceof CgyError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.details ? { details: error.details } : {}),
      ...(verbose && error.stack ? { stack: error.stack } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'unexpected',
    message,
    ...(verbose && error instanceof Error && error.stack ? { stack: error.stack } : {}),
  };
}

/** No prompts or spinners when stdin is not a terminal or CI is set (SPEC.md §7). */
export function isInteractive(stdin: { isTTY?: boolean }, env: NodeJS.ProcessEnv): boolean {
  return Boolean(stdin.isTTY) && !env.CI;
}
