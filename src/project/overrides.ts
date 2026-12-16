import { parse } from 'yaml';
import { toYaml } from './files.js';
import { resolvePlaceholders } from './placeholders.js';
import type { ProjectConfig } from './config.js';

/**
 * Applies an environment's overrides (cognigy.yaml) to file contents:
 * top-level fields of the named YAML files are replaced, placeholders in the
 * override values resolved. Returns the paths that were changed.
 */
export function applyOverrides(
  files: Map<string, string>,
  config: ProjectConfig,
  envName: string,
  processEnv: NodeJS.ProcessEnv,
): string[] {
  const overrides = config.overrides[envName] ?? {};
  const touched: string[] = [];
  for (const [path, fields] of Object.entries(overrides)) {
    const text = files.get(path);
    if (text === undefined) continue;
    const data = parse(text) as Record<string, unknown>;
    Object.assign(data, resolvePlaceholders(fields, processEnv, `overrides for '${envName}' (${path})`));
    files.set(path, toYaml(data));
    touched.push(path);
  }
  return touched;
}
