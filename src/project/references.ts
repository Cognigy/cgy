import type { Issue } from './config.js';
import type { LoadedDoc } from './loader.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * References between resources that must point at something in the files:
 * agents to their persona, LLM, skills, tools and hook flows; skills to their
 * bundled tools; tools to the flow they run; LLMs and MCP servers to their
 * connection; endpoints to the agent or flow they serve.
 */
export function checkReferences(docs: LoadedDoc[]): Issue[] {
  const refs = new Map<string, Set<string>>();
  for (const d of docs) {
    if (typeof d.doc.referenceId !== 'string') continue;
    if (!refs.has(d.type)) refs.set(d.type, new Set());
    refs.get(d.type)?.add(d.doc.referenceId);
  }
  const issues: Issue[] = [];
  const need = (doc: LoadedDoc, field: string, type: string, label: string, value: unknown): void => {
    if (typeof value !== 'string' || value === '') return;
    if (!refs.get(type)?.has(value)) issues.push({ path: doc.path, message: `${field} points at ${label} ${value}, which is not in the files` });
  };

  for (const d of docs) {
    if (d.type === 'aiAgentV2') {
      need(d, 'largeLanguageModelReferenceId', 'largeLanguageModel', 'LLM', d.doc.largeLanguageModelReferenceId);
      for (const entry of asList(d.doc.localizedData)) {
        if (!isObj(entry)) continue;
        need(d, 'personaReferenceId', 'aiAgentV2Persona', 'persona', entry.personaReferenceId);
        for (const s of asList(entry.skillReferenceIds)) need(d, 'skillReferenceIds', 'aiAgentV2Skill', 'skill', s);
        for (const t of asList(entry.toolReferenceIds)) need(d, 'toolReferenceIds', 'aiAgentV2Tool', 'tool', t);
      }
      const preTurn = isObj(d.doc.hooks) ? asList(d.doc.hooks.preTurn) : [];
      for (const h of preTurn) {
        if (isObj(h) && isObj(h.handler)) need(d, 'hooks', 'flow', 'flow', h.handler.flowReferenceId);
      }
    }
    if (d.type === 'aiAgentV2Skill') {
      for (const t of asList(d.doc.bundledTools)) need(d, 'bundledTools', 'aiAgentV2Tool', 'tool', t);
    }
    if (d.type === 'aiAgentV2Tool') {
      for (const p of asList(d.doc.parameters)) {
        if (isObj(p) && p.key === 'flowReferenceId') need(d, 'parameters.flowReferenceId', 'flow', 'flow', p.value);
      }
    }
    if (d.type === 'largeLanguageModel') need(d, 'connectionId', 'connection', 'connection', d.doc.connectionId);
    if (d.type === 'aiAgentV2McpServer') need(d, 'authConnectionReferenceId', 'connection', 'connection', d.doc.authConnectionReferenceId);
    if (d.type === 'endpoint') {
      if (d.doc.targetType === 'agent') need(d, 'agentId', 'aiAgentV2', 'agent', d.doc.agentId);
      else need(d, 'flowId', 'flow', 'flow', d.doc.flowId);
    }
  }
  return issues;
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Markdown files that still contain `TODO:` lines from `cgy add`. */
export function leftoverTodos(files: Map<string, string>): string[] {
  // Markdown starting a line with "TODO:", code with a "// TODO:" comment (the templates of `cgy add`).
  return [...files].filter(([p, t]) => (p.endsWith('.md') && /^TODO:/m.test(t)) || (p.endsWith('.ts') && /^\s*\/\/ TODO:/m.test(t))).map(([p]) => p).sort();
}
