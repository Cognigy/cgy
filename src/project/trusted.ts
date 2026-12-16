import { basename, dirname } from 'node:path';
import { ConfigError } from '../errors.js';
import { parseConfig, type EnvironmentConfig, type ProjectConfig } from './config.js';
import { fileAtRef } from './git.js';

/** The settings that decide where an environment's API key is sent, which key, and which project it reads. */
const CONNECTION = ['baseUrl', 'apiKey', 'projectRef'] as const;

/**
 * For jobs that run a branch's files with an API key, such as the plan of a
 * pull request: refuses when the environment's `baseUrl`, `apiKey` or
 * `projectRef` differ from `cognigy.yaml` at `ref` (the target branch), before
 * any API call. A branch then cannot send the key to another host, nor show
 * another project the key can read in the plan (SPEC.md §8).
 */
export async function checkTrustedRef(config: ProjectConfig, env: EnvironmentConfig, ref: string): Promise<void> {
  const file = basename(config.path);
  const at = await fileAtRef(dirname(config.path), ref, file);
  if (at.ref === 'missing') {
    throw new ConfigError(`Git ref '${ref}' not found`, {
      code: 'config.trusted_ref_missing',
      hint: 'Fetch it first: the job needs the target branch (actions/checkout with fetch-depth: 0, or git fetch).',
      details: { ref },
    });
  }
  if (at.ref === 'ambiguous') {
    // Whoever can push a tag named like the branch would decide what is trusted.
    throw new ConfigError(`Git ref '${ref}' is ambiguous: a tag or branch has the same name`, {
      code: 'config.trusted_ref_ambiguous',
      hint: 'Pass the full name, for example refs/remotes/origin/main. Nothing was sent.',
      details: { ref },
    });
  }
  const refuse = (message: string, changed: Array<{ field: string; branch: string; trusted?: string }> = []): never => {
    throw new ConfigError(message, {
      code: 'config.untrusted_connection',
      hint: `A reviewer checks this change and merges the pull request; later branches are checked against ${ref} with it. Nothing was sent.`,
      details: { ref, environment: env.name, changed },
    });
  };
  if (at.text === undefined) refuse(`${file} does not exist at ${ref}: '${env.name}' cannot be checked against it`);
  let trusted: EnvironmentConfig | undefined;
  try {
    trusted = parseConfig(at.text as string, `${ref}:${file}`).environments[env.name];
  } catch {
    refuse(`${file} at ${ref} is not valid: '${env.name}' cannot be checked against it`);
  }
  if (!trusted) return refuse(`${file} at ${ref} has no environment '${env.name}'`);
  const changed = CONNECTION.filter((f) => same(f, env[f]) !== same(f, trusted[f])).map((field) => ({ field, branch: env[field], trusted: trusted[field] }));
  if (changed.length > 0) {
    refuse(`This branch changes the connection of '${env.name}': ${changed.map((c) => `${c.field} ${c.branch} (${ref}: ${c.trusted})`).join(', ')}`, changed);
  }
}

function same(field: (typeof CONNECTION)[number], value: string): string {
  return field === 'baseUrl' ? value.replace(/\/+$/, '') : value;
}
