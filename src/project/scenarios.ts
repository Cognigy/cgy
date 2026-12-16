import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { Issue } from './config.js';
import type { LoadedDoc } from './loader.js';

/**
 * Simulator scenarios in `tests/scenarios/<name>.yaml` (SPEC.md §6, §7 `cgy test`).
 * A scenario has no target (ADR 0001 T2): the agent is chosen when it runs.
 *
 * ```yaml
 * $kind: scenario
 * name: Greeting
 * agent: acme-support          # folder or name; default: the only agent
 * persona: { name: Sam, description: A polite customer who writes short messages. }
 * mission: Say hello and ask what the assistant can help with.
 * maxTurns: 4                  # default 6
 * runs: 2                      # simulated conversations per test run (default 2)
 * pass: 1                      # share of runs that must succeed (default 1)
 * criteria:
 *   - name: Offers help
 *     text: The agent greets the customer and offers to help.
 * ```
 */

export const SCENARIO_DIR = 'tests/scenarios';
const KEYS = new Set(['$kind', 'name', 'agent', 'persona', 'mission', 'maxTurns', 'runs', 'pass', 'criteria']);

export interface Scenario {
  /** Project-relative path of the file. */
  path: string;
  name: string;
  agent?: string;
  persona: { name: string; description: string };
  mission: string;
  maxTurns: number;
  runs: number;
  pass: number;
  criteria: Array<{ name: string; text: string }>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Reads and checks every scenario file; problems are returned together. */
export function readScenarios(root: string): { scenarios: Scenario[]; issues: Issue[] } {
  const dir = join(root, SCENARIO_DIR);
  const scenarios: Scenario[] = [];
  const issues: Issue[] = [];
  if (!existsSync(dir)) return { scenarios, issues };
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()) {
    const path = `${SCENARIO_DIR}/${file}`;
    let raw: unknown;
    try {
      raw = parse(readFileSync(join(dir, file), 'utf8'));
    } catch (error) {
      issues.push({ path, message: `not valid YAML: ${(error as Error).message.split('\n')[0]}` });
      continue;
    }
    const s = parseScenario(raw, path, issues);
    if (s) scenarios.push(s);
  }
  const seen = new Map<string, string>();
  for (const s of scenarios) {
    const other = seen.get(s.name);
    if (other) issues.push({ path: s.path, message: `name '${s.name}' is also used by ${other}` });
    seen.set(s.name, s.path);
  }
  return { scenarios, issues };
}

export function parseScenario(raw: unknown, path: string, issues: Issue[]): Scenario | undefined {
  const at = (message: string) => issues.push({ path, message });
  if (!isObj(raw)) {
    at('must be a mapping');
    return undefined;
  }
  const before = issues.length;
  for (const k of Object.keys(raw)) if (!KEYS.has(k)) at(`unknown key '${k}' (allowed: ${[...KEYS].join(', ')})`);
  if (raw.$kind !== 'scenario') at('$kind must be scenario');
  if (!text(raw.name)) at('name is required');
  else if (/[\\/:*?"<>|¥]/.test(raw.name)) at('name must not contain \\ / : * ? " < > | ¥ (the Simulator refuses them)');
  if (raw.agent !== undefined && !text(raw.agent)) at('agent must be an agent folder or name');
  if (!isObj(raw.persona) || !text(raw.persona.name) || !text(raw.persona.description)) at('persona needs name and description');
  if (!text(raw.mission)) at('mission is required: what the simulated customer wants');
  const int = (key: string, min: number, max: number, def: number): number => {
    const v = raw[key];
    if (v === undefined) return def;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) at(`${key} must be a whole number from ${min} to ${max}`);
    return v as number;
  };
  const maxTurns = int('maxTurns', 1, 50, 6);
  const runs = int('runs', 1, 20, 2);
  let pass = 1;
  if (raw.pass !== undefined) {
    if (typeof raw.pass !== 'number' || raw.pass <= 0 || raw.pass > 1) at('pass must be a share of runs, more than 0 and at most 1 (e.g. 0.8)');
    else pass = raw.pass;
  }
  const criteria: Scenario['criteria'] = [];
  if (!Array.isArray(raw.criteria) || raw.criteria.length === 0) at('criteria: at least one, each with name and text');
  else {
    raw.criteria.forEach((c, i) => {
      if (!isObj(c) || !text(c.name) || !text(c.text)) at(`criteria[${i}] needs name and text`);
      else criteria.push({ name: c.name, text: c.text });
    });
  }
  if (issues.length > before) return undefined;
  const persona = raw.persona as { name: string; description: string };
  return {
    path,
    name: raw.name as string,
    ...(raw.agent ? { agent: raw.agent as string } : {}),
    persona: { name: persona.name, description: persona.description },
    mission: raw.mission as string,
    maxTurns,
    runs,
    pass,
    criteria,
  };
}

/** What the Simulator stores; a change makes a new scenario there. */
export function scenarioDefinition(s: Scenario): Obj {
  return {
    personaName: s.persona.name,
    persona: s.persona.description,
    mission: s.mission,
    maxTurns: s.maxTurns,
    successCriteria: s.criteria.map((c) => ({ type: 'text', params: { name: c.name, text: c.text } })),
  };
}

/**
 * The scenario's name in the Simulator: `cgy <name> (<hash>)`. The hash is of
 * the definition, so a changed scenario is a new one and runs never mix.
 */
export function simulatorName(s: Scenario): string {
  const hash = createHash('sha256').update(JSON.stringify(scenarioDefinition(s))).digest('hex').slice(0, 8);
  return `${simulatorPrefix(s)}(${hash})`;
}

export function simulatorPrefix(s: Scenario): string {
  return `cgy ${s.name} `;
}

/** The agent a scenario runs against: by folder or name, or the only agent. */
export function scenarioAgent(s: Scenario, docs: LoadedDoc[]): LoadedDoc | Issue {
  const agents = docs.filter((d) => d.type === 'aiAgentV2');
  const nameOf = (d: LoadedDoc) => {
    const l = Array.isArray(d.doc.localizedData) ? (d.doc.localizedData[0] as Obj | undefined) : undefined;
    return String(l?.name ?? d.doc.name ?? '');
  };
  if (!s.agent) {
    if (agents.length === 1) return agents[0] as LoadedDoc;
    return { path: s.path, message: agents.length === 0 ? 'the project has no agent to test' : `set agent: the project has ${agents.length} agents (${agents.map(nameOf).join(', ')})` };
  }
  const match = agents.filter((d) => d.path.split('/')[1] === s.agent || nameOf(d) === s.agent);
  if (match.length === 1) return match[0] as LoadedDoc;
  return { path: s.path, message: `agent '${s.agent}' ${match.length === 0 ? 'is not in the files' : 'is ambiguous'} (agents: ${agents.map(nameOf).join(', ')})` };
}
