import type { ApiClient, ApiBase } from './client.js';

/** How to delete one resource type through the API (ADR 0001 F4). */
const DELETE_PATHS: Record<string, { base: ApiBase; path: string; projectQuery?: boolean }> = {
  aiAgentV2: { base: 'agents', path: '/agents', projectQuery: true },
  aiAgentV2Skill: { base: 'agents', path: '/skills', projectQuery: true },
  aiAgentV2Tool: { base: 'agents', path: '/tools', projectQuery: true },
  aiAgentV2McpServer: { base: 'agents', path: '/mcp-servers', projectQuery: true },
  aiAgentV2Persona: { base: 'agents', path: '/agentpersonas', projectQuery: true },
  flow: { base: 'core', path: '/flows' },
  largeLanguageModel: { base: 'core', path: '/largelanguagemodels' },
  connection: { base: 'core', path: '/connections' },
};

/**
 * Safe order (ADR 0001 F4): things that use others go first. Deleting a
 * project's last agent also deletes its personas, so personas come after
 * agents and may already be gone; connections last, because the platform
 * does not stop you deleting one that an LLM still uses.
 */
export const DELETE_ORDER = ['aiAgentV2', 'aiAgentV2Skill', 'aiAgentV2Tool', 'aiAgentV2McpServer', 'aiAgentV2Persona', 'flow', 'largeLanguageModel', 'connection'];

export function canDelete(type: string): boolean {
  return type in DELETE_PATHS;
}

export async function deleteResource(api: ApiClient, projectId: string, type: string, id: string): Promise<void> {
  const target = DELETE_PATHS[type];
  if (!target) throw new Error(`Deleting ${type} is not supported`);
  await api.delete(target.base, `${target.path}/${id}`, target.projectQuery ? { projectId } : undefined);
}
