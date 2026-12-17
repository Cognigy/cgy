#!/usr/bin/env node
import { unsupportedNode } from './node-version.js';

// Before the rest loads: on an older Node.js an import may fail before cgy could say why.
const oldNode = unsupportedNode(process.version);
if (oldNode) process.stderr.write(`Warning: ${oldNode}\n`);

const { commands } = await import('./commands/index.js');
const { run } = await import('./main.js');

// The only place that sets the process exit code (SPEC.md §10).
process.exitCode = await run(
  process.argv.slice(2),
  { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() },
  commands,
);
