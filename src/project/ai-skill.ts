/**
 * The skill `cgy init` writes for AI coding clients (SPEC.md §6): how to work
 * on a cgy project, in the Agent Skills format (a SKILL.md with `name` and
 * `description` frontmatter). Project-scoped: it lives in the project's own
 * dot-folders, never in a resource folder (`skills/` holds the AI Agent's
 * skills). Pure: no I/O.
 *
 * The same text goes to every path in AI_SKILL_PATHS: `.claude/skills/` is
 * what Claude Code reads, `.agents/skills/` what Codex and Gemini CLI read;
 * GitHub Copilot and Cursor read either.
 *
 * One page: the workflow and the rules; `cgy <command> --help` has the rest.
 * Keep it current: test/ai-skill.test.ts fails when a command, an option or
 * an exit code it names does not match the program.
 */

export const AI_SKILL_NAME = 'cgy';

/** Where the skill is written, relative to the project root. */
export const AI_SKILL_PATHS = [`.claude/skills/${AI_SKILL_NAME}/SKILL.md`, `.agents/skills/${AI_SKILL_NAME}/SKILL.md`];

const DESCRIPTION =
  'Work on this NiCE Cognigy project with the cgy CLI. Use for any task that touches cognigy.yaml, the resource folders (agents, personas, skills, tools, mcp-servers, llms, connections, flows, endpoints, knowledge-stores, project, tests/scenarios) or a cgy command, for example pulling changes made in Cognigy, editing an AI Agent, skill, tool or Flow, validating, planning, deploying (apply), testing, releasing or rolling back.';

const BODY = [
  '# Working on a NiCE Cognigy project with cgy',
  '',
  'This directory is a NiCE Cognigy project kept in git. `cgy` (the NiCE Cognigy CLI) pulls the project from Cognigy into these files and deploys the files to the environments named in `cognigy.yaml`. Git is the source of truth: a deploy creates, updates and deletes resources until the environment matches the files. Changes normally reach the environments through a pull request and the pipeline.',
  '',
  '`cgy --help` and `cgy <command> --help` list the commands and their options. This file has the workflow and the rules.',
  '',
  '## Rules',
  '',
  '1. **Secrets.** Never read, print, copy or commit `.env` files, API keys or other credentials. In the files a secret is a `${env:NAME}` placeholder: never put a value in its place. When a command reports that a variable is not set, stop and ask the user to set it in the shell.',
  '2. **Pull before you edit.** Resources may have changed in Cognigy. Run `cgy pull --env <env>` on your branch before you edit files, so that you edit what the environment has now.',
  '3. **Drift.** When a command reports changes made in Cognigy since the last deploy (exit 3), stop and show the output to the user. Do not retry and do not work around it.',
  '4. **Safety options.** Never pass `--discard-drift`, `--allow-older`, `--delete-endpoints`, `--force` or `--no-verify` on your own initiative. Each one switches off a check. Report what the check found and let the user decide.',
  '5. **Your work ends with a commit and a pull request.** Never merge a pull request: a reviewer does. `cgy apply`, `cgy release`, `cgy rollback` and `cgy knowledge copy` change a live environment. Run them only as "Deploying" below says.',
  "6. **Environments and pipeline.** Never change an environment's `baseUrl`, `apiKey`, `projectRef` or `protected` in `cognigy.yaml`, or the pipeline files (`.github/workflows/cognigy-*.yml`, `.gitlab-ci.yml`), unless the user asked for that change; then show it to them. These decide where the API keys go and what reaches production. When the plan of a pull request refuses such a change (`config.untrusted_connection`), that is for a reviewer: do not work around it.",
  '',
  '## The loop',
  '',
  '```bash',
  'cgy pull --env dev        # merge what changed in Cognigy into the branch',
  '# edit the files; add new resources with cgy add',
  'cgy validate              # check the files',
  'cgy plan --env dev        # what a deploy would create, update, rename and delete',
  '# commit, push and open a pull request: the pipeline deploys it',
  '```',
  '',
  '- Environment names come from `cognigy.yaml`. `--env <name>` selects one; `CGY_ENV` sets a default.',
  '- `cgy pull` needs a git identity and the resource folders without uncommitted changes. It commits a merge. When the same lines changed on both sides, it lists the files and exits 1: resolve them and `git commit`, or `git merge --abort`. `cgy pull --dry-run` writes nothing.',
  '- Add a resource with `cgy add <type> <name>` (`cgy add --help` lists the types), never by copying a folder: it writes every field the platform expects and a fresh `referenceId`. Replace the `TODO:` text it writes.',
  '- `cgy validate` checks `cognigy.yaml`, the resource files, the references between them and the test scenarios. With `--env` or `CGY_ENV` it also fails when a variable that `cognigy.yaml` names for that environment, such as its API key, is not set. It does not check the `CGY_CONNECTION_*` and `CGY_ENDPOINT_*` variables of the resource files.',
  '- Show the user the plan when it deletes or renames a resource.',
  '',
  '## Deploying',
  '',
  '```bash',
  'cgy apply --env dev --yes      # make the environment match the committed files',
  'cgy test --env dev             # run the scenarios in tests/scenarios; exit 5 when one fails',
  'cgy release --env dev --yes    # the endpoints serve a snapshot of the deployed commit',
  'cgy rollback --env dev --yes   # the endpoints go back to the previous release',
  '```',
  '',
  '- Run `cgy apply`, `cgy release`, `cgy rollback` or `cgy knowledge copy` only when the user asked for that change in that environment. `cgy test` changes nothing.',
  '- Never run them against a protected environment (`protected: true` in `cognigy.yaml`, usually production), even when the user asks for it. Changes reach it through a pull request and the pipeline: tell the user so.',
  '- Pass `--yes` only when the user asked for the change. Never run one of them as a preview: the preview is `cgy plan --env <env>`. Without `--yes` they refuse the changes they list and exit 2, but that is a safeguard, not a promise that nothing is written.',
  '- Commit before `cgy apply`. Apply records the deployed commit only from a clean working tree, and drift is checked against that commit.',
  '- `cgy apply` stops before any change when the variables of a new connection or endpoint are not set: ask the user to set them.',
  '- When apply stops on drift (exit 3), the user decides: `cgy pull --env <env>` keeps the change made in Cognigy, `--discard-drift` overwrites it.',
  '',
  '## Files',
  '',
  '```',
  'cognigy.yaml                           environments, overrides, settings of cgy',
  'agents/<name>/agent.yaml               with instructions.md and description.md next to it',
  'personas/<name>/persona.yaml',
  'skills/<name>/skill.yaml               with instructions.md',
  'tools/<name>/tool.yaml',
  'mcp-servers/<name>/mcp-server.yaml',
  'llms/<name>/llm.yaml',
  'connections/<name>/connection.yaml     credentials as ${env:CGY_CONNECTION_<NAME>_<FIELD>}',
  'flows/<name>/flow.yaml                 with chart.yaml, settings.yaml, nodes/ and code/',
  'endpoints/<name>/endpoint.yaml         secrets as ${env:CGY_ENDPOINT_<NAME>_<FIELD>}',
  'project/locales/<locale>.yaml          and project/settings.yaml',
  'knowledge-stores/<name>/store.yaml     with one .ctxt file per source',
  'tests/scenarios/<name>.yaml            scenarios for cgy test',
  '```',
  '',
  '- Every YAML file starts with `$kind:`, the resource type. Keep it, and keep `referenceId`: resources are matched and refer to each other by it, in every environment.',
  '- Long text and code are separate files, referenced from the YAML as `{ $file: instructions.md }`. Edit the Markdown or TypeScript file, not the reference.',
  '- Never write internal IDs, timestamps or secret values into resource files.',
  '- A folder is named after its resource. To rename a resource, change its `name` and its folder together: a deploy renames it in place. To delete one, delete its folder: a deploy deletes it in the environment.',
  '- Endpoints and knowledge stores are the exception: they have no `referenceId` that holds in every environment, so they are matched by name. A new `name` makes a new resource and deletes the old one: the new endpoint has a new URL, the new store is built again. Change the `name` of one of these only when the user asked for it, and show the plan first.',
  '- `cgy pull` owns the resource folders and `project/`: it removes files there that the environment no longer has. Keep notes and other files outside them.',
  '- Flow agents (set up on the Flow agents tab of the Flows page and run by the Flow Agent node) are not in the files: `cgy` does not pull, deploy or delete them. Change them in Cognigy; never add files for them. `agents/` holds the agents.',
  '',
  '## Output and exit codes',
  '',
  '`--json` prints one JSON document on stdout with `warnings`; for errors `{ "error": { "code", "message", "hint", "details" }, "result", "warnings" }`, where `result` (when there) is what a failed `apply` or `knowledge copy` did before it stopped. Warnings also go to stderr. On an error, follow its `hint`.',
  '',
  '| Code | Meaning |',
  '| ---- | ------- |',
  '| 0 | Success. `cgy plan` exits 0 also when it lists changes or drift: only `--detailed-exitcode` makes it exit 4 or 3 |',
  '| 1 | Error: API failure, invalid files, a merge conflict, apply incomplete |',
  '| 2 | Usage error, or a command that needs `--yes` ran without it |',
  '| 3 | Drift: apply would undo changes made in Cognigy, or a release would not be the deployed commit |',
  '| 4 | `cgy plan --detailed-exitcode`: changes pending |',
  '| 5 | `cgy test`: a scenario failed |',
  '',
].join('\n');

/** The SKILL.md text: frontmatter (`name`, `description`) and the instructions. */
export function aiSkillText(): string {
  return `---\nname: ${AI_SKILL_NAME}\ndescription: ${DESCRIPTION}\n---\n\n${BODY}`;
}

/** Path (relative to the project root) → content of every file of the skill. */
export function aiSkillFiles(): Record<string, string> {
  const text = aiSkillText();
  return Object.fromEntries(AI_SKILL_PATHS.map((path) => [path, text]));
}
