import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UsageError } from '../errors.js';
import type { CommandContext, CommandRegistrar } from '../main.js';
import { findConfig, loadConfig } from '../project/config.js';
import { docsFromFiles, readProjectFiles } from '../project/loader.js';
import { addAgent, addFlow, addMcpServer, addPersona, addSkill, addTool, type FlowType, type McpAuth, type ScaffoldContext, type ScaffoldResult, type ToolParameter } from '../project/scaffold.js';

export interface AddResult {
  kind: string;
  name: string;
  referenceId: string;
  created: string[];
  changed: string[];
}

export const addCommand: CommandRegistrar = (program, context) => {
  const add = program.command('add').description('Add a new resource to the project files, with all the fields the platform expects');

  add
    .command('skill <name>')
    .description('Add a skill (its name becomes lowercase-with-hyphens, as the platform requires)')
    .requiredOption('--description <text>', 'when the agent should use this skill (the agent reads this to decide)')
    .option('--agent <agent>', 'attach the skill to this agent (folder or name)')
    .action((name: string, opts: { description: string; agent?: string }) =>
      run(context, 'skill', (ctx) => addSkill(ctx, { name, description: opts.description, agent: opts.agent }), opts.agent ? `cgy plan  # + skills/…, ~ agents/${opts.agent}` : 'cgy add skill … --agent <agent> attaches it; or add its referenceId to an agent'),
    );

  add
    .command('agent <name>')
    .description('Add an agent')
    .option('--role <text>', 'short role, e.g. "Customer support specialist"')
    .option('--persona <persona>', 'brand persona (folder or name); default: the only one')
    .option('--llm <llm>', 'LLM (folder or name); default: the only one or the project default')
    .option('--voice', 'a voice agent instead of a text agent', false)
    .action((name: string, opts: { role?: string; persona?: string; llm?: string; voice: boolean }) =>
      run(context, 'agent', (ctx) => addAgent(ctx, { name, ...opts }), 'cgy plan'),
    );

  add
    .command('persona <name>')
    .description('Add a brand persona')
    .action((name: string) => run(context, 'persona', (ctx) => addPersona(ctx, { name }), 'cgy add agent … --persona <name> uses it'));

  add
    .command('mcp-server <name>')
    .description('Add an MCP server; its tools are imported in Cognigy (Discover tools) and pulled')
    .requiredOption('--url <url>', 'the server URL, e.g. https://mcp.example.com/mcp')
    .option('--auth <auth>', 'none, oAuth2 or customHeader', 'none')
    .option('--connection <connection>', 'oAuth2 / customHeader: the connection that holds the credentials (folder or name)')
    .option('--header <name:value...>', 'a plain request header, not a secret (repeatable)', collect, [])
    .option('--timeout <seconds>', 'request timeout in seconds', '12')
    .action((name: string, opts: { url: string; auth: string; connection?: string; header: string[]; timeout: string }) => {
      const headers = Object.fromEntries(opts.header.map(parseHeader));
      run(
        context,
        'mcp-server',
        (ctx) => addMcpServer(ctx, { name, url: opts.url, auth: opts.auth as McpAuth, connection: opts.connection, headers, timeout: Number(opts.timeout) }),
        'cgy plan',
      );
    });

  add
    .command('tool <name>')
    .description('Add a tool that runs a Flow (Execute Tool Flow); its name becomes lowercase_with_underscores')
    .requiredOption('--description <text>', 'when the agent should call this tool (the agent reads this to decide)')
    .option('--param <key:description...>', 'an argument the agent fills in, e.g. --param "sku:The product SKU" (repeatable)', collect, [])
    .option('--flow <flow>', 'run this existing tool Flow (folder or name); default: a new Flow named after the tool')
    .option('--agent <agent>', 'attach the tool to this agent (folder or name)')
    .action((name: string, opts: { description: string; param: string[]; flow?: string; agent?: string }) => {
      const parameters = opts.param.map(parseParam);
      run(context, 'tool', (ctx) => addTool(ctx, { name, description: opts.description, flow: opts.flow, parameters, agent: opts.agent }), 'cgy plan');
    });

  add
    .command('flow <name>')
    .description('Add a Flow: a tool Flow (ends in Tool Result) or a pre-turn Flow (ends in Continue to AI Agent)')
    .option('--type <type>', 'tool or pre-turn', 'tool')
    .option('--agent <agent>', 'pre-turn only: make it the pre-turn hook of this agent (folder or name)')
    .action((name: string, opts: { type: string; agent?: string }) => {
      if (opts.type !== 'tool' && opts.type !== 'pre-turn') throw new UsageError(`--type must be tool or pre-turn, not '${opts.type}'.`);
      run(context, 'flow', (ctx) => addFlow(ctx, { name, type: opts.type as FlowType, agent: opts.agent }), opts.type === 'tool' ? "cgy add tool … --flow <name> runs it" : 'cgy plan');
    });

  // `cgy add` alone lists what can be added.
  add.action(() => {
    throw new UsageError('Say what to add: skill, agent, persona, tool, flow or mcp-server.', { hint: "Run 'cgy add --help'." });
  });
};

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseParam(value: string): ToolParameter {
  const at = value.indexOf(':');
  if (at <= 0) throw new UsageError(`--param '${value}': write it as key:description, e.g. "sku:The product SKU".`);
  return { key: value.slice(0, at).trim(), description: value.slice(at + 1).trim() };
}

/** Header names that carry credentials: those belong in a connection, not in git. */
const SECRET_HEADER = /(authorization|token|secret|password|api[-_]?key|cookie)/i;

function parseHeader(value: string): [string, string] {
  const at = value.indexOf(':');
  if (at <= 0) throw new UsageError(`--header '${value}': write it as name:value, e.g. "X-Tenant:acme".`);
  const name = value.slice(0, at).trim();
  if (SECRET_HEADER.test(name)) {
    throw new UsageError(`--header ${name} looks like a credential: headers are stored in git. Put it in a connection and use --auth customHeader --connection <connection>.`);
  }
  return [name, value.slice(at + 1).trim()];
}

function run(context: () => CommandContext, kind: string, make: (ctx: ScaffoldContext) => ScaffoldResult, next: string): void {
  const { output, options, cwd } = context();
  const config = loadConfig(findConfig(cwd, options.config));
  const files = readProjectFiles(config.root);
  const result = make({ docs: docsFromFiles(files), files });

  for (const path of result.created.keys()) {
    if (existsSync(join(config.root, path))) throw new UsageError(`${path} already exists.`);
  }
  for (const [path, text] of [...result.created, ...result.changed]) {
    mkdirSync(dirname(join(config.root, path)), { recursive: true });
    writeFileSync(join(config.root, path), text);
  }

  output.result<AddResult>(
    { kind, name: result.name, referenceId: result.referenceId, created: [...result.created.keys()], changed: [...result.changed.keys()] },
    (r) =>
      [
        `Added ${r.kind} '${r.name}' (referenceId ${r.referenceId}).`,
        ...r.created.map((p) => `  + ${p}`),
        ...r.changed.map((p) => `  ~ ${p}`),
        'Replace the TODO text, then:',
        `  ${next}`,
        '  cgy apply --yes',
      ].join('\n'),
  );
}
