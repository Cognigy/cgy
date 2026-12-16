import { randomUUID } from 'node:crypto';
import { parse } from 'yaml';
import { ConfigError, UsageError } from '../errors.js';
import { KIND_KEY, renderFiles, serialize, slug, toYaml } from './files.js';
import type { LoadedDoc } from './loader.js';
import type { NormalizedDoc } from './normalize.js';

/**
 * Templates for new resources (`cgy add`), with the fields the platform
 * expects, a fresh referenceId, and references to the project's existing
 * resources. Pure: returns the files to write.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface ScaffoldResult {
  /** Files to create (must not exist yet). */
  created: Map<string, string>;
  /** Existing files to overwrite, e.g. an agent a new skill is attached to. */
  changed: Map<string, string>;
  referenceId: string;
  /** The name as stored (skills are normalized to lowercase-with-hyphens). */
  name: string;
}

export interface ScaffoldContext {
  docs: LoadedDoc[];
  /** Project files as text, project-relative. */
  files: Map<string, string>;
  newId?: () => string;
}

/** The platform's default voice settings for a new brand persona (as the Cognigy UI creates it). */
const DEFAULT_VOICE = {
  ttsDisableCache: false,
  ttsLabel: 'ElevenLabs - English',
  ttsLanguage: 'English',
  ttsModel: 'eleven_multilingual_v2',
  ttsVendor: 'ElevenLabs',
  ttsVoice: 'sarah_voice',
};

const SAFETY = {
  safetySettings: {
    avoidCopyrightInfringements: true,
    avoidHarmfulContent: true,
    avoidUngroundedContent: true,
    preventJailbreakAndManipulation: true,
  },
};

function nameOf(d: LoadedDoc): string {
  if (typeof d.doc.name === 'string') return d.doc.name;
  const first = Array.isArray(d.doc.localizedData) ? d.doc.localizedData[0] : undefined;
  return isObj(first) && typeof first.name === 'string' ? first.name : '';
}

function folderOf(d: LoadedDoc): string {
  return d.path.split('/').slice(0, 2).join('/');
}

/** Folder names, alphabetically: the way users refer to resources. */
function names(docs: LoadedDoc[]): string {
  return docs.map((d) => folderOf(d).split('/')[1]).sort().join(', ');
}

/** A resource of `type` by folder name (`acme`, `skills/acme`) or by its name. */
function find(ctx: ScaffoldContext, type: string, ref: string, label: string): LoadedDoc {
  const all = ctx.docs.filter((d) => d.type === type);
  const hit = all.find((d) => folderOf(d) === ref || folderOf(d).split('/')[1] === ref || nameOf(d) === ref);
  if (!hit) throw new UsageError(`No ${label} '${ref}'. Available: ${names(all) || 'none'}`);
  return hit;
}

/** `usable` narrows the default choice (not what `ref` may name), e.g. no embedding models for an agent. */
function pick(ctx: ScaffoldContext, type: string, ref: string | undefined, label: string, flag: string, preferred?: (d: LoadedDoc) => boolean, usable: (d: LoadedDoc) => boolean = () => true): LoadedDoc {
  if (ref) return find(ctx, type, ref, label);
  const all = ctx.docs.filter((d) => d.type === type && usable(d));
  if (all.length === 1) return all[0] as LoadedDoc;
  const pref = preferred ? all.filter(preferred) : [];
  if (pref.length === 1) return pref[0] as LoadedDoc;
  if (all.length === 0) throw new ConfigError(`The project has no ${label} yet.`, { hint: label === 'persona' ? "Create one with 'cgy add persona <name>'." : "Create it in Cognigy and run 'cgy pull'." });
  throw new UsageError(`Choose a ${label} with ${flag}: ${names(all)}`);
}

function primaryLocale(ctx: ScaffoldContext): string {
  const locales = ctx.docs.filter((d) => d.type === 'locale');
  const primary = locales.find((l) => l.doc.primary === true) ?? locales[0];
  if (!primary) throw new ConfigError('The project has no locale in project/locales/.', { hint: "Run 'cgy pull' first." });
  return String(primary.doc.name);
}

function freeFolder(ctx: ScaffoldContext, folder: string): void {
  const taken = [...ctx.files.keys()].some((p) => p.startsWith(`${folder}/`) && !p.endsWith('.gitkeep'));
  if (taken) throw new UsageError(`${folder} already exists. Choose another name.`);
}

function yaml(kind: string, data: Obj): string {
  return toYaml({ [KIND_KEY]: kind, ...data });
}

export function addSkill(ctx: ScaffoldContext, opts: { name: string; description: string; agent?: string }): ScaffoldResult {
  const name = slug(opts.name, '');
  if (!name) throw new UsageError('A skill name needs letters or digits.');
  if (ctx.docs.some((d) => d.type === 'aiAgentV2Skill' && d.doc.name === name)) throw new UsageError(`A skill named '${name}' already exists.`);
  const folder = `skills/${name}`;
  freeFolder(ctx, folder);
  const agent = opts.agent ? find(ctx, 'aiAgentV2', opts.agent, 'agent') : undefined;
  const referenceId = (ctx.newId ?? randomUUID)();

  const created = new Map([
    [
      `${folder}/skill.yaml`,
      // No `bundledTools: []`: the platform stores a skill without tools without the field.
      yaml('aiAgentV2Skill', { description: opts.description, instructions: { $file: 'instructions.md' }, name, referenceId, source: 'user' }),
    ],
    [`${folder}/instructions.md`, 'TODO: Write the steps the agent follows when this skill applies, one per line.\n'],
  ]);
  const changed = new Map<string, string>();
  if (agent) changed.set(agent.path, attach(ctx, agent, 'skillReferenceIds', referenceId));
  return { created, changed, referenceId, name };
}

export function addPersona(ctx: ScaffoldContext, opts: { name: string }): ScaffoldResult {
  const folder = `personas/${slug(opts.name, 'persona')}`;
  freeFolder(ctx, folder);
  // Copy a working voice configuration: the platform rejects empty values.
  const existing = ctx.docs.find((d) => d.type === 'aiAgentV2Persona' && isObj(d.doc.voiceConfig));
  const referenceId = (ctx.newId ?? randomUUID)();
  const created = new Map([
    [
      `${folder}/persona.yaml`,
      yaml('aiAgentV2Persona', {
        description: { $file: 'description.md' },
        image: '',
        imageOptimizedFormat: false,
        name: opts.name,
        referenceId,
        speakingStyle: { completeness: 'balanced', customInstructions: '', formality: 'professional', useCustomInstructions: false },
        voiceConfig: existing ? existing.doc.voiceConfig : DEFAULT_VOICE,
      }),
    ],
    [`${folder}/description.md`, 'TODO: Describe the brand: who it is, its tone and what it never does.\n'],
  ]);
  return { created, changed: new Map(), referenceId, name: opts.name };
}

export type McpAuth = 'none' | 'oAuth2' | 'customHeader';
export const MCP_AUTH: McpAuth[] = ['none', 'oAuth2', 'customHeader'];

/**
 * An MCP server, as the platform stores it: empty headers are left out, the
 * timeout defaults to 12 seconds. oAuth2 and customHeader need a connection
 * that holds the credentials (headers are not secret).
 */
export function addMcpServer(ctx: ScaffoldContext, opts: { name: string; url: string; auth?: McpAuth; connection?: string; headers?: Record<string, string>; timeout?: number }): ScaffoldResult {
  const auth = opts.auth ?? 'none';
  if (!MCP_AUTH.includes(auth)) throw new UsageError(`Unknown --auth '${auth}' (${MCP_AUTH.join(', ')})`);
  let url: URL;
  try {
    url = new URL(opts.url);
  } catch {
    throw new UsageError(`--url '${opts.url}' is not a URL`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new UsageError(`--url must be http or https, not ${url.protocol}`);
  if (auth === 'none' && opts.connection) throw new UsageError('--connection only goes with --auth oAuth2 or customHeader');
  const connection = auth === 'none' ? undefined : opts.connection ? find(ctx, 'connection', opts.connection, 'connection') : undefined;
  if (auth !== 'none' && !connection) throw new UsageError(`--auth ${auth} needs --connection: the connection that holds the credentials`);
  const timeout = opts.timeout ?? 12;
  if (!Number.isInteger(timeout) || timeout < 1) throw new UsageError('--timeout must be a whole number of seconds');

  const folder = `mcp-servers/${slug(opts.name, 'mcp-server')}`;
  freeFolder(ctx, folder);
  const referenceId = (ctx.newId ?? randomUUID)();
  const data: Obj = { authType: auth, name: opts.name, referenceId, timeoutSeconds: timeout, url: opts.url };
  if (connection) data.authConnectionReferenceId = connection.doc.referenceId;
  if (opts.headers && Object.keys(opts.headers).length > 0) data.headers = opts.headers;
  return { created: new Map([[`${folder}/mcp-server.yaml`, yaml('aiAgentV2McpServer', data)]]), changed: new Map(), referenceId, name: opts.name };
}

export function addAgent(ctx: ScaffoldContext, opts: { name: string; role?: string; persona?: string; llm?: string; voice?: boolean }): ScaffoldResult {
  const folder = `agents/${slug(opts.name, 'agent')}`;
  freeFolder(ctx, folder);
  const persona = pick(ctx, 'aiAgentV2Persona', opts.persona, 'persona', '--persona');
  const llm = pick(ctx, 'largeLanguageModel', opts.llm, 'LLM', '--llm', (d) => d.doc.isDefault === true, (d) => d.doc.modelGroup !== 'embedding');
  const locale = primaryLocale(ctx);
  const referenceId = (ctx.newId ?? randomUUID)();
  const created = new Map([
    [
      `${folder}/agent.yaml`,
      yaml('aiAgentV2', {
        agentType: opts.voice ? 'voice' : 'text',
        guardrails: SAFETY,
        largeLanguageModelReferenceId: llm.doc.referenceId,
        localizedData: [
          {
            description: { $file: 'description.md' },
            instructions: { $file: 'instructions.md' },
            knowledge: { context: '', ragMode: '', ragType: '' },
            localeReferenceId: `localeRef:${locale}`,
            name: opts.name,
            personaReferenceId: persona.doc.referenceId,
            role: opts.role ?? '',
            // The platform keeps an empty tool list but drops an empty skill list.
            toolReferenceIds: [],
          },
        ],
        referenceId,
      }),
    ],
    [`${folder}/description.md`, 'TODO: Who the agent is and how it comes across.\n'],
    [`${folder}/instructions.md`, 'TODO: How the agent does its job: steps, rules, what to hand over to a person.\n'],
  ]);
  return { created, changed: new Map(), referenceId, name: opts.name };
}

/** Adds a referenceId to a list in every locale entry of an agent, editing its YAML as YAML. */
function attach(ctx: ScaffoldContext, agent: LoadedDoc, field: 'skillReferenceIds' | 'toolReferenceIds', referenceId: string): string {
  const data = parse(ctx.files.get(agent.path) ?? '') as Obj;
  for (const entry of Array.isArray(data.localizedData) ? data.localizedData : []) {
    if (!isObj(entry)) continue;
    const list = Array.isArray(entry[field]) ? (entry[field] as unknown[]) : [];
    if (!list.includes(referenceId)) entry[field] = [...list, referenceId];
  }
  return toYaml(data);
}

export type FlowType = 'tool' | 'pre-turn';

/**
 * A Flow the way the Cognigy UI creates it: Start → (Code) → closing node → End,
 * with its settings, default state and intent group. A tool Flow ends in Tool
 * Result (what the tool call returns), a pre-turn Flow in Continue to AI Agent.
 */
function flowDocs(ctx: ScaffoldContext, name: string, type: FlowType): { docs: NormalizedDoc[]; referenceId: string } {
  const newId = ctx.newId ?? randomUUID;
  const ref = newId();
  const flowKey = `flow:${ref}`;
  const chartKey = `chart@${flowKey}`;
  const locale = `locale:${primaryLocale(ctx)}`;
  const node = (label: string, nodeType: string, config: Obj, entry = false): NormalizedDoc => {
    const id = newId();
    return {
      key: `nodeData:${id}`,
      type: 'nodeData',
      doc: {
        analyticsLabel: null,
        chartReference: chartKey,
        comment: '',
        commentColor: '',
        extension: '@cognigy/basic-nodes',
        isDisabled: false,
        isEntryPoint: entry,
        label,
        localizedData: [{ config, localeReference: locale }],
        mock: { code: '', isEnabled: false },
        referenceId: id,
        resourceReference: flowKey,
        type: nodeType,
      },
    };
  };
  const chain =
    type === 'tool'
      ? [
          node('Start', 'start', {}, true),
          node('Prepare Result', 'code', {
            code: '// TODO: The tool\'s logic. The arguments the agent passed are in input.data.toolArgs.\ninput.toolResult = input.data.toolArgs;\n',
          }),
          node('Tool Result', 'agentV2ResolveToolAction', { answer: '{{JSON.stringify(input.toolResult)}}', shareConversationHistory: 'lastExchangeOnly' }),
          node('End', 'end', {}),
        ]
      : [
          node('Start', 'start', {}, true),
          node('Continue to AI Agent', 'agentV2ContinueToAgent', { customData: {}, dataMode: 'forward', text: '{{input.text}}', turnContext: {} }),
          node('End', 'end', {}),
        ];
  // Sorted by node, as pull writes them.
  const relations = chain.map((n, i) => ({ _id: `rel@${n.key}`, children: [], next: chain[i + 1]?.key ?? null, node: n.key })).sort((a, b) => a.node.localeCompare(b.node));
  const docs: NormalizedDoc[] = [
    {
      key: flowKey,
      type: 'flow',
      doc: {
        attachedFlows: [],
        chartReference: chartKey,
        context: {},
        img: '',
        kind: type === 'tool' ? 'flowExecutionTool' : 'preTurnFlow',
        localizedData: [{ attachedLexiconReferences: [], localeReference: locale }],
        name,
        referenceId: ref,
      },
    },
    { key: chartKey, type: 'chart', doc: { relations, resourceReference: flowKey } },
    {
      key: `flowSettings@${flowKey}`,
      type: 'flowSettings',
      doc: {
        continueExecutionAfterAttachedFlow: false,
        continueExecutionAfterDefaultReply: false,
        continueExecutionAfterNegativeConfirmation: false,
        flowIntentMappingOrder: 'joint',
        flowReference: flowKey,
        implicitSlotParsing: 'disabled',
        lexiconSlotsWithSubMatches: false,
        localeSettings: [],
        passDefaultRepliesIntoFlow: false,
        useAttachedFlowContinueAfterDefaultReply: true,
        useAttachedFlowImplicitSlotParsing: false,
        useAttachedFlowPassDefaultRepliesIntoFlow: true,
        useAttachedFlowThresholds: true,
        useIntentDefaultRepliesAsExamples: true,
      },
    },
    ...(() => {
      const state = newId();
      const intents = newId();
      return [
        { key: `flowState:${state}`, type: 'flowState', doc: { flowReference: flowKey, intentReferences: [], isDefault: true, name: 'default', referenceId: state, type: 'blacklist' } },
        { key: `intentTrainGroup:${intents}`, type: 'intentTrainGroup', doc: { flowReference: flowKey, lexiconsInServiceMatcher: true, localeReference: locale, nluOptions: {}, referenceId: intents } },
      ];
    })(),
    ...chain,
  ];
  return { docs, referenceId: ref };
}

/** The files `cgy pull` would write for these documents, as text. */
function filesOf(docs: NormalizedDoc[]): Map<string, string> {
  return new Map([...renderFiles(docs)].map(([path, content]) => [path, serialize(content)]));
}

export function addFlow(ctx: ScaffoldContext, opts: { name: string; type: FlowType; agent?: string }): ScaffoldResult {
  const folder = `flows/${slug(opts.name, 'flow')}`;
  freeFolder(ctx, folder);
  const agent = opts.agent ? find(ctx, 'aiAgentV2', opts.agent, 'agent') : undefined;
  if (agent && opts.type !== 'pre-turn') throw new UsageError('--agent attaches a pre-turn Flow. To give an agent a tool Flow, use \'cgy add tool\'.');
  const { docs, referenceId } = flowDocs(ctx, opts.name, opts.type);
  const created = filesOf(docs);
  const changed = new Map<string, string>();
  if (agent) changed.set(agent.path, setPreTurn(ctx, agent, referenceId));
  return { created, changed, referenceId, name: opts.name };
}

export interface ToolParameter {
  key: string;
  description: string;
}

/** Tool names are what the LLM calls: lowercase with underscores, like the platform's own. */
export function toolName(value: string): string {
  return slug(value, '').replace(/-/g, '_');
}

export function addTool(ctx: ScaffoldContext, opts: { name: string; description: string; flow?: string; parameters: ToolParameter[]; agent?: string }): ScaffoldResult {
  const name = toolName(opts.name);
  if (!name) throw new UsageError('A tool name needs letters or digits.');
  if (ctx.docs.some((d) => d.type === 'aiAgentV2Tool' && d.doc.name === name)) throw new UsageError(`A tool named '${name}' already exists.`);
  const folder = `tools/${slug(name)}`;
  freeFolder(ctx, folder);
  const agent = opts.agent ? find(ctx, 'aiAgentV2', opts.agent, 'agent') : undefined;
  for (const p of opts.parameters) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.key) || p.key === 'flowReferenceId') throw new UsageError(`Parameter '${p.key}': use letters, digits and underscores (and not flowReferenceId).`);
  }

  const created = new Map<string, string>();
  let flowRef: string;
  if (opts.flow) {
    const flow = find(ctx, 'flow', opts.flow, 'flow');
    if (flow.doc.kind !== 'flowExecutionTool') throw new UsageError(`${folderOf(flow)} is not a tool Flow (its kind is ${String(flow.doc.kind)}).`);
    flowRef = String(flow.doc.referenceId);
  } else {
    // A new tool Flow named after the tool: "lookup_stock" → "Lookup Stock".
    const flowName = name.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    freeFolder(ctx, `flows/${slug(flowName, 'flow')}`);
    const flow = flowDocs(ctx, flowName, 'tool');
    for (const [p, text] of filesOf(flow.docs)) created.set(p, text);
    flowRef = flow.referenceId;
  }

  const referenceId = (ctx.newId ?? randomUUID)();
  created.set(
    `${folder}/tool.yaml`,
    yaml('aiAgentV2Tool', {
      builtinSlug: 'execute-tool-flow',
      description: opts.description,
      execution: 'native',
      name,
      parameters: [
        { description: 'referenceId of the Cognigy Flow to run. Must live in the same project as this agent.', key: 'flowReferenceId', mode: 'dynamic', name: 'flowReferenceId', type: 'string', value: flowRef },
        ...opts.parameters.map((p) => ({ description: p.description, key: p.key, mode: 'aiFilled', name: p.key, type: 'string', value: null })),
      ],
      referenceId,
      source: 'builtin',
      type: 'execute-tool-flow',
    }),
  );
  const changed = new Map<string, string>();
  if (agent) changed.set(agent.path, attach(ctx, agent, 'toolReferenceIds', referenceId));
  return { created, changed, referenceId, name };
}

/** Sets an agent's pre-turn hook (an agent has at most one). */
function setPreTurn(ctx: ScaffoldContext, agent: LoadedDoc, flowReferenceId: string): string {
  const data = parse(ctx.files.get(agent.path) ?? '') as Obj;
  const hooks = isObj(data.hooks) ? data.hooks : {};
  if (Array.isArray(hooks.preTurn) && hooks.preTurn.length > 0) {
    throw new UsageError(`${folderOf(agent)} already has a pre-turn Flow; an agent has at most one. Remove its hooks entry first.`);
  }
  data.hooks = { ...hooks, preTurn: [{ handler: { flowReferenceId, kind: 'conversationFlow' } }] };
  return toYaml(data);
}
