/** Resource folders of a project (SPEC.md §6), relative to the project root. */
export const RESOURCE_FOLDERS = [
  'agents',
  'personas',
  'skills',
  'tools',
  'mcp-servers',
  'llms',
  'connections',
  'knowledge-stores',
  'flows',
  'endpoints',
  'tests/scenarios',
] as const;

/** Lines `cgy init` makes sure are in the project's .gitignore. */
export const GITIGNORE_LINES = ['.env', '.env.*'];

/** CGY_<ENV>_API_KEY, e.g. "staging-eu" -> CGY_STAGING_EU_API_KEY. */
export function apiKeyVariable(envName: string): string {
  return `CGY_${envName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}
