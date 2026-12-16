#!/usr/bin/env node
import { commands } from './commands/index.js';
import { run } from './main.js';

// The only place that sets the process exit code (SPEC.md §10).
process.exitCode = await run(
  process.argv.slice(2),
  { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() },
  commands,
);
