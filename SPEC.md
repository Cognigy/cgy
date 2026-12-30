# NiCE Cognigy CLI — Specification

Status: **draft, pre-implementation**. This document is the source of truth for
what the CLI does. Code follows the spec; when behaviour changes, the spec is
updated in the same pull request.

- Product name: **NiCE Cognigy CLI** ("the CLI" after first mention)
- npm package: `@cognigy/cgy`
- Command: `cgy`

---

## 1. Purpose

The CLI makes a git repository the home of a NiCE Cognigy project. Teams pull
what they build in Cognigy into readable files, review changes in pull
requests, and let pipelines deploy any commit to dev, staging and production —
with a preview first, automated tests as a gate, and releases that can be
rolled back.

It is built for the current Cognigy agent model (agents, brand personas, tools,
skills, MCP servers) and handles flows and endpoints alongside it.

It replaces the earlier [Cognigy CLI](https://github.com/Cognigy/Cognigy-CLI)
(`@cognigy/cognigy-cli`, command `cognigy`) for CI/CD use. The two can be
installed side by side.

## 2. Principles

1. **Git is the source of truth** for every environment except dev.
2. **Dev is a sandbox.** Building in the Cognigy UI is welcome there; changes
   reach other environments only through git.
3. **Live traffic runs a release snapshot.** Deploying changes a project's
   working state; customers see a change only when it is released.
4. **Preview before change.** Every command that writes has a plan or dry run.
5. **Every command can run unattended.** Correct exit codes, no prompts without
   a terminal, machine-readable output.
6. **No secrets in git.** Ever.
7. **Never lose a change silently.** Conflicts and drift are surfaced, not
   overwritten.

## 3. Requirements

| ID  | Requirement | Meaning |
| --- | ----------- | ------- |
| R1  | Git is the source of truth | The repo describes the full desired state: applying it creates, updates **and deletes** resources. |
| R2  | One repo, many environments | Named environments in one config file, with per-environment overrides. |
| R3  | Files independent of a project's IDs | Resources are identified by name / reference ID, never by a project's internal IDs. A repo pulled from one project applies to an empty one. |
| R4  | Reviewable diffs | Pulling twice without changes produces no diff. Prompts are Markdown, code is JS/TS, config is YAML with stable key order. |
| R5  | Preview before change | `plan` lists creates, updates, deletes and drift; also renders as Markdown for PR comments. |
| R6  | Built for pipelines | Documented exit codes, no prompts in non-interactive mode, `--json` on every command, retries with backoff. |
| R7  | No secrets in git | Credentials are `${env:NAME}` placeholders, resolved at apply time, never written on pull. |
| R8  | Tests as a release gate | Simulator scenarios live in the repo; `cgy test` fails the run and writes JUnit XML. |
| R9  | Traceable releases and rollback | Each release is a snapshot named after the commit; it can go to candidate endpoints first and is promoted to the customer endpoints after a final test; rollback re-points endpoints to the previous release. |
| R10 | Current agent model first | Agents, personas, tools, skills, MCP servers, language models and connections are supported from the first release. |
| R11 | Easy to extend | Each resource type is a self-contained module behind one interface. |
| R12 | Light install | No browser automation, document parsing or LLM libraries. Ships as an npm package and a container image. |
| R13 | Three-way pull | `pull` merges environment changes using the last deployed commit as the base; it never writes over the current branch. |
| R14 | Deployed commit is recorded | Every `apply` records the deployed commit per environment: in the environment itself (the deploy record), so every clone and pipeline reads the same commit, and as a git tag in the clone. |
| R15 | Drift stops deploys | `apply` stops when it would undo a change made in the environment outside git, unless `--discard-drift` is given; `plan` reports drift. |
| R16 | Merge-friendly file format | One file per agent, skill, tool and flow node; long text in Markdown; layout data in separate files. |
| R17 | Code is compiled by the platform | Package import does not compile Code nodes or endpoint transformers yet ([ADR 0001](docs/decisions/0001-deploy-mechanism.md) P14). Until the platform does, `apply` re-saves every changed Code node and transformer through the API after the import, and `release` snapshots only after that. |
| R18 | Identity by reference ID | Resources are matched across environments by `referenceId`; flow nodes too. Endpoints, which have none, are matched by name. |
| R19 | Preview environments | `cgy env create --from-branch` creates a temporary project, deploys the branch and returns its endpoint; `cgy env destroy` deletes it. |

### Out of scope for 1.0

Lexicons (the one the CLI writes itself as the deploy record excepted, §9),
localization and translation, CSV import/export, and ingesting
files or websites from git (a managed store holds CTXT, the chunks
themselves; §13 Q7). Stores that are not managed in git are copied between
environments with `cgy knowledge copy`. Legacy AI Agents are not
deployed by `cgy`; they stay with the earlier CLI.

## 4. Concepts

| Term | Meaning |
| ---- | ------- |
| Project | A git repository containing `cognigy.yaml` and resource files. |
| Environment | A named target (e.g. `dev`, `staging`, `prod`): one Cognigy project on one installation. |
| Resource | One deployable item: agent, persona, skill, tool, MCP server, language model, connection, flow, endpoint, scenario, … |
| Desired state | The resources described by the repo at a commit, with the environment's overrides applied. |
| Actual state | What exists in the environment right now. |
| Deployed commit | The commit last applied to an environment: the one its deploy record names, or, for an environment without a record, the one the clone's deployed tag points at (§9). |
| Deploy record | A lexicon named `cgy deployed <env>` in the environment's project, written by `apply`; its description holds the deployed commit. |
| Deployed tag | `cgy/deployed/<env>`: the deployed commit as a git tag in the clone that applied it. |
| Drift | Difference between the desired state at the deployed commit and the actual state. |
| Release | A snapshot named after a commit that the environment's endpoints serve. |

## 5. Configuration

`cognigy.yaml` at the repository root:

```yaml
version: 1
project: support

environments:
  dev:
    baseUrl: https://api-dev.example.com
    projectRef: support-dev
    apiKey: ${env:CGY_DEV_API_KEY}
  staging:
    baseUrl: https://api-staging.example.com
    projectRef: support-staging
    apiKey: ${env:CGY_STAGING_API_KEY}
  prod:
    baseUrl: https://api.example.com
    projectRef: support-prod
    apiKey: ${env:CGY_PROD_API_KEY}
    protected: true          # never applied from a dirty working tree or a commit without the deployed one; UI drift blocks deploys
    release:                 # optional
      endpoints: [Webchat]   # endpoints customers use (default: all but the candidates)
      candidate: [Webchat Test]  # endpoints that get a release first (optional)
      keep: 3                # release snapshots kept (default 3, at least 2)

overrides:
  prod:
    llms/main.yaml:
      model: main-model-prod
    endpoints/webchat/endpoint.yaml:
      active: false

pull:                        # optional
  authors: true              # commit pulled changes as the Cognigy users who made them (default true; §9)

knowledge:                   # optional
  stores: [Returns FAQ]      # knowledge stores managed in git as CTXT files, or `all` (default none)
```

- `${env:NAME}` placeholders may appear in `cognigy.yaml` and in resource files.
  They are resolved at apply time; a missing variable is an error.
- `pull` never writes resolved secret values. Fields the platform marks as
  secret are written back as their placeholder.
- `apiKey` must be exactly one placeholder; a literal value is rejected by
  `validate` and every other command.
- `cognigy.yaml` is found in the current directory or the nearest parent, like
  git; `--config` overrides that. Unknown keys are errors.
- `--env` selects the environment. `CGY_ENV` sets a default.
- Environments are usually **separate installations** (each with its own
  `baseUrl`), but can be different projects on the same installation.
- Credentials are never deployed from packages. Connections are created or
  updated per environment through the API from the environment's secrets.

## 6. Repository layout

```
cognigy.yaml
agents/<name>/agent.yaml               settings; text in Markdown next to it
agents/<name>/instructions.md          (instructions.<locale>.md with several locales)
agents/<name>/description.md
personas/<name>/persona.yaml
personas/<name>/description.md
skills/<name>/skill.yaml
skills/<name>/instructions.md
tools/<name>/tool.yaml
mcp-servers/<name>/mcp-server.yaml
llms/<name>/llm.yaml
connections/<name>/connection.yaml     credentials as ${env:CGY_CONNECTION_<NAME>_<FIELD>}
flows/<name>/flow.yaml
flows/<name>/chart.yaml                how the nodes are connected
flows/<name>/settings.yaml
flows/<name>/nodes/<label>-<id>.yaml   one file per node
flows/<name>/code/<label>-<id>.ts      Code node source
flows/<name>/states/…, intents/…
project/locales/<locale>.yaml
project/speech-settings.yaml
project/settings.yaml                  Generative AI (LLM per use case) and Knowledge AI settings
knowledge-stores/<name>/store.yaml     a store in knowledge.stores: name, description, language, its sources
knowledge-stores/<name>/<source>.ctxt  one per source: its chunks as CTXT
endpoints/<name>/endpoint.yaml         by name (no referenceId); secrets as ${env:CGY_ENDPOINT_<NAME>_<FIELD>}
endpoints/<name>/transformer.ts        the endpoint's transformer
tests/scenarios/<name>.yaml            Simulator scenarios for cgy test
.claude/skills/cgy/SKILL.md            the skill for AI coding clients (written by cgy init; not a resource)
.agents/skills/cgy/SKILL.md            the same text, for clients that read .agents/skills
```

File rules:

- Folder names are slugs of the resource name; on a clash the later resource
  gets a short id suffix. Node files carry a short id because labels repeat.
- A locale name in a file name (`instructions.<locale>.md`, Code node
  sources) stays as it is when it has only letters, digits, `-` and `_`
  (`en-US`); any other name is slugged. Two locales with the same file-name
  part (ignoring case) get a number (`en-us-2`).
- `pull` writes only inside the resource folders. A path that would leave
  them (an absolute path, a `.` or `..` part, a backslash) stops the pull
  before anything is written (exit 1, `pull.unsafe_path`).
- Every YAML file starts with `$kind:` (the platform's resource type; `$`
  because resources such as flows have their own `kind` field); all other
  keys are sorted; lines are never folded.
- Long text and code are separate files, referenced as `{ $file: <path> }`
  relative to the YAML file.
- Connection credentials are `${env:…}` placeholders. `pull` generates names
  for new ones and keeps names already in the files; `plan` compares which
  credential fields exist, not their values.
- `plan` compares YAML by content: quoting, key order and indentation are not
  changes, and an empty list is the same as no list (the platform omits some
  empty lists).
- Resources refer to each other by `referenceId`, which is the same in every
  environment (ADR 0001 P8). Package-local ids never appear; locales are
  referred to by name (`locale:en-US`, `localeRef:en-US`), and so are
  knowledge stores (`knowledgeStore:<name>`): each environment's store has its
  own `referenceId`. `apply` uses the target's store with that name and stops
  before any change if there is none, or more than one (store names must be
  unique per project). `pull` keeps the `referenceId` of a store whose name is
  not unique, with a warning.
- Knowledge stores listed in `knowledge.stores` are folders: `store.yaml`
  names each source and its CTXT file. Stores and sources are matched by name.
  CTXT is written in one canonical form (header `version` and `tags`, trailing
  spaces trimmed, chunk metadata sorted, values as text), and files in git are
  read through it, so formatting alone is never a change. `pull` lists chunks
  that CTXT cannot hold as they are (a blank line splits a chunk, a last
  `` `key: value` `` line becomes metadata, disabled chunks): they change on
  their first deploy from git. `apply` creates a store through the API (after
  the project settings: it needs the Knowledge Search model), deletes the
  sources git does not have, and uploads each new or changed source (a
  changed one is deleted first); the platform chunks and embeds it. What
  refers to a store this apply creates is imported after the store exists.
  Removing a store's folder deletes the store.
- Volatile fields (internal IDs, timestamps, author fields, project
  assignments) and computed fields (compiled code) are never written.
- `cgy pull` owns the resource folders and `project/`: files in them that the
  environment no longer has are removed (`.gitkeep` excepted).
- Each file type gets a JSON Schema in the CLI, used by `validate` and editors
  (M3).

**Skill for AI coding clients.** `cgy init` writes a project-scoped skill in
the [Agent Skills](https://agentskills.io/specification) format (a `SKILL.md`
with `name` and `description` frontmatter), so that an agentic client opened
on the project directory knows how to work with `cgy` without anything
installed globally. The same text goes to two paths: `.claude/skills/cgy/`
(Claude Code) and `.agents/skills/cgy/` (Codex, Gemini CLI); GitHub Copilot
and Cursor read either.

- It is not a resource. It lives in dot-folders, outside the resource folders
  (`skills/` holds the AI Agent's skills), and `pull`, `plan`, `apply` and
  `validate` never read it as a resource or write it. It is committed with
  the project: like any uncommitted file, it makes the working tree unclean,
  and `apply` then does not tag the deployed commit (§9).
- It is one page: the workflow and the rules. The loop is pull, edit (new
  resources with `cgy add`), `validate`, `plan`, commit and a pull request;
  the pipeline deploys. It also has the file layout (`$kind`, `referenceId`,
  renames and deletes, endpoints and knowledge stores matched by name) and
  the exit codes, and points to `cgy <command> --help` for everything else.
- It states the rules an agent keeps: never read or commit `.env` files or
  credentials; pull before editing; stop on drift; never `--discard-drift`,
  `--allow-older`, `--delete-endpoints`, `--force` or `--no-verify` on its
  own initiative; `apply`, `release`, `rollback` and `knowledge copy` only
  when the user asked for that change in that environment, with `--yes` only
  then, and never against a protected environment, even when the user asks:
  that goes through a pull request and the pipeline.
- It must not go stale: a test fails when it names a command the CLI does
  not have, an option that does not exist on the command it is used with, or
  exit codes that differ from the CLI's, or when a resource folder is missing
  from its layout. It ships with the CLI, so it contains no ids, credentials
  or internal links.
- A project refreshes it after upgrading `cgy` with
  `cgy init --ai-skill --force`, which overwrites the project's own edits.
  The skill does not tell agents to do this. A warning when the project's
  copy is older than the CLI can come later.

## 7. Commands

| Command | Behaviour |
| ------- | --------- |
| `cgy add skill <name> --description <text> [--agent <a>]` | Add a skill with every field the platform expects and a fresh `referenceId`; the name becomes lowercase-with-hyphens; `--agent` attaches it. |
| `cgy add agent <name> [--role] [--persona] [--llm] [--voice]` | Add an agent using the project's primary locale and an existing persona and LLM (the only one, or the default LLM). |
| `cgy add persona <name>` | Add a brand persona; voice settings are copied from an existing persona. Starter text in `add` files is marked `TODO:` (`// TODO:` in code); `validate` warns until it is replaced. |
| `cgy add tool <name> --description <text> [--param key:description]… [--flow <f>] [--agent <a>]` | Add a tool that runs a Flow (Execute Tool Flow); the name becomes lowercase_with_underscores. Each `--param` is an argument the agent fills in. Without `--flow` it also adds a new tool Flow named after the tool: Start → Code (returns the arguments; a `// TODO:` to replace) → Tool Result → End. Other builtin tools (HTTP request, knowledge search, …) are created in Cognigy and pulled. |
| `cgy add flow <name> [--type tool\|pre-turn] [--agent <a>]` | Add a Flow as the Cognigy UI creates it: a tool Flow ends in Tool Result, a pre-turn Flow in Continue to AI Agent; `--agent` makes a pre-turn Flow the agent's hook (an agent has at most one). |
| `cgy add mcp-server <name> --url <url> [--auth none\|oAuth2\|customHeader --connection <c>] [--header name:value]… [--timeout <s>]` | Add an MCP server as the platform stores it (empty headers left out, timeout 12 s). oAuth2 and customHeader need the connection that holds the credentials; headers are plain and stored in git, so header names that look like credentials are refused. Its tools are imported in Cognigy and pulled. |
| `cgy init --base-url <url> --project-ref <ref> [--ci github\|gitlab] [--no-ai-skill]` | Create `cognigy.yaml` with one environment (named by `--env`, default `dev`), the folder layout, `.gitignore` entries for `.env` files and the skill for AI coding clients (§6; not with `--no-ai-skill`). `--ci` also writes a pipeline (§8) for the environments `staging` and `prod`. In a project that already has `cognigy.yaml`, `init --ci` writes only the pipeline and `init --ai-skill` only the skill (both options: both). Existing pipeline and skill files are kept unless `--force`. The result (text, and `ci` and `aiSkill` with `--json`) lists the files written and the files kept. |
| `cgy pull --env <env>` | Bring the environment's resources into the files (§6). With a deployed commit (§9) it merges the environment's changes since the deploy into the branch and commits the merge (three-way); without one it writes the files. When the environment records a commit that the clone does not have, and the branch has commits, it merges from the clone's deployed tag (the last deploy the clone knows) with a warning, and without that tag refuses (exit 1, `pull.base_missing`) instead of writing without a merge. It reads the deploy record before and after it reads the environment, reads both again when a deploy ended in between, and refuses (exit 1, `pull.deploy_in_progress`) when that happens twice. Refuses uncommitted changes in the resource folders; `--force` writes the environment over the files without merging, `--dry-run` shows what differs. Fields overridden for the environment keep the values already in the files. The merged changes are committed as the Cognigy users who made them (`pull.authors`, §9). |
| `cgy validate` | Offline checks: `cognigy.yaml`, resource files, references between resources (agent → persona, LLM, skills, tools, hook flows; skill → tools; tool → flow; LLM → connection; MCP server → connection), leftover `TODO:` text (warning). Also the variables of the environment (`--env`, `CGY_ENV`, or the only one defined): unset variables are errors when the environment was chosen explicitly, warnings otherwise, so `validate` runs without secrets. `apply` refuses broken references before any change. |
| `cgy build [--out <zip>]` | Build the package `apply` imports from the files: fresh internal ids, no compiled code, connection credentials left out (set through the API). Mainly for inspection. |
| `cgy plan --env <env>` | Compare the files (with the environment's overrides) with the environment, rendered exactly as `pull` would write it; list resources to create, update, rename and delete with the files that differ. A rename is a resource whose folder changed (same type and `referenceId`); `apply` replaces it in place. Moving only the folder is reported and not applied, because the folder follows the resource's name. `--format text\|markdown`, `--json`, `--detailed-exitcode` (exit 4 when there are changes, 3 when applying would undo drift). `--trusted-ref <ref>` (for pull request jobs, which run a branch's files with a key): before the key is read, refuses (exit 1, `config.untrusted_connection`) when the environment's `baseUrl`, `apiKey` or `projectRef` differ from `cognigy.yaml` at that git ref (the key would go elsewhere, or the plan would show another project), or the ref has no such environment; `config.trusted_ref_missing` when the clone lacks the ref, `config.trusted_ref_ambiguous` when the name matches more than one ref (a tag named like the branch would win: pipelines pass `refs/remotes/origin/<branch>`). Also reports drift (§9). |
| `cgy apply --env <env> --yes` | Make the environment match the files (see "Deploy path" in §10). Shows the plan, and the existing connections whose credentials it sets (those whose variables are all set; credentials are never compared, so they are not in the plan); without `--yes` it changes nothing in the environment (exit 2 when there is a plan to apply or credentials to set). With an empty plan (and `--yes` when there are credentials to set) it still moves the deployed tag: the environment's resources match that commit. Not when HEAD does not contain the deployed commit, or a shallow clone cannot tell: then the tag and the deploy record stay unless `--allow-older`, so that the branch that has the deployed commit does not look behind. Imports only what changes, `replace` for everything that exists; re-saves Code nodes of imported flows and stops (exit 1, `apply.code_error`) when one does not compile, because the platform saves such code and only marks the node; sets connection credentials from the environment; deletes removed resources in a safe order; refuses (exit 3, before any change) to undo drift (§9) unless `--discard-drift`; tags the commit `cgy/deployed/<env>` (only when the resource folders and `cognigy.yaml`, or the file given with `--config`, have no uncommitted changes, other files do not matter; deploying uncommitted changes removes the tag); verifies with a second plan (`--no-verify` skips it) and exits 1 if differences remain; then, with `--yes` and nothing left to apply, records the commit in the environment (the deploy record, §9), or that what is deployed is not a commit when the resource folders or the config file had uncommitted changes. It warns when no branch of a remote has the recorded commit. For protected environments it refuses (exit 1, `apply.dirty`) uncommitted changes in the same paths. When the deployed commit (§9) is not in HEAD's history, applying takes its changes back and drift cannot see it (the environment still equals the deployed commit): it warns, and for protected environments refuses before any change unless `--allow-older`. HEAD is then either an ancestor of the deployed commit (an older commit: an old pipeline run started again, or a stale checkout; exit 1, `apply.older_commit`) or on another line of history (a branch that started before the deploy and was not updated; exit 1, `apply.diverged_commit`). In a shallow clone the history between the two commits can be cut off: git then cannot tell whether HEAD contains the deployed commit, and the warning or error says that and to fetch the history. An older commit is certain also in a shallow clone. In a protected environment it also refuses (exit 1, `apply.endpoint_delete`, before any change) to delete endpoints unless `--delete-endpoints`: an endpoint that is created again gets a new URL. |
| `cgy knowledge copy <store> --from <env> --to <env> --yes` | Copy a knowledge store that is not managed in git from one environment to another, by package: all sources, chunks and their embeddings, no ingesting. The target store becomes an exact copy (replaced in place when it is the same store; a store of that name made in the target is deleted first) and keeps the source's `referenceId`. Refuses when the target's Knowledge Search model differs from the model the chunks were embedded with, when sources are still ingesting, or when a name is not unique; verifies the copy by sources and chunk counts. Without `--yes` it shows what it would replace (exit 2). |
| `cgy test --env <env> [--candidate] [--scenario <name>]… [--junit <file>] [--timeout <minutes>]` | Run the Simulator scenarios in `tests/scenarios` against the environment's agent and wait for the results; with `--candidate`, against the release the candidate endpoints serve (the snapshot as the run's `entrypoint`) instead of the project. A scenario file (`$kind: scenario`) has `name`, `agent` (folder or name; default the only agent), `persona` (`name`, `description`), `mission`, `maxTurns` (6), `runs` (2), `pass` (share of runs that must succeed, 1) and `criteria` (`name`, `text`: AI-judged). Each is created in the Simulator without a target, named `cgy <name> (<hash of the definition>)`, so a changed scenario is a new one and its old version is deleted; runs use the agent's LLM and locale. Exit 5 when a scenario has fewer successful runs than it needs, with each failed criterion's reason; `--junit` writes one test case per run. `validate` checks scenario files offline. Limitation: the Simulator does not run tool calls for current AI Agents (ADR 0001 T6). |
| `cgy release --env <env> --yes` | Snapshot the environment as its deployed commit (§9) and switch its endpoints (`release.endpoints`, default all) to the snapshot; tag the commit `cgy/released/<env>`. With `release.candidate`, only the candidate endpoints switch (customers keep the previous release, no tag), and a candidate that is replaced before it was promoted is deleted, so rollback never lands on a release customers never had. Every switched endpoint uses its own project's connections (`overrideSnapshotConnections`), so credentials stay with the environment. Refuses (exit 3) when the environment changed since the deploy (endpoints excepted: snapshots do not contain them) unless `--force`. Snapshot name `cgy <env> <commit7> <yyyymmdd-hhmm>`, description `cgy release: env=<env> commit=<sha>`. Keeps the newest `release.keep` release snapshots plus any an endpoint serves, deleting older ones; when the project has as many snapshots as the platform allows, deletes the oldest unused release first. Releasing a commit the endpoints already serve does nothing. |
| `cgy release --env <env> --from <source> --yes` | Release what the source environment's customer endpoints serve, the release tested there, instead of snapshotting this environment: its snapshot is copied into this project (package, download, upload; it keeps the source's name and description, as the platform cannot rename it) and the endpoints in scope switch to it as with any release (the candidates first, if any; tag on the customer endpoints). Releases copied from other environments count as this environment's for `release`, `--promote`, `rollback` and `status` (environments on the same project excepted). Refuses (exit 1) when this project lacks a connection the release's commit has (matched by `referenceId`): the endpoints would keep the source's credentials; and when a knowledge store the release's agents use has another `referenceId` here, or is missing: snapshots contain no stores, so the release would search the source's stores (stores made through the API, such as those managed in git, get their own `referenceId` per environment; `cgy knowledge copy` keeps it). `--force` releases anyway. Warns when `cognigy.yaml` overrides files differently for the two environments (the release has the source's values; endpoints excepted) and when this project is not the release's commit. A release copied before is used again. |
| `cgy release --env <env> --promote [--commit <commit>] --yes` | Switch the customer endpoints to the release the candidate endpoints serve and tag its commit `cgy/released/<env>`. Refuses without `release.candidate`, when the candidates serve no release, or (with `--commit`, for pipelines) when the candidate is another commit than the one tested. |
| `cgy rollback --env <env> [--to <commit>] --yes` | Switch the customer endpoints to the previous release snapshot (or the release of `--to`, a commit prefix or snapshot name) and move `cgy/released/<env>`. The project itself keeps what was applied last. Refuses when the endpoints serve different releases. |
| `cgy env create --from-branch` | Create a temporary preview project, deploy the current branch, print its endpoint (R19). |
| `cgy env destroy <name>` | Delete a preview project. |
| `cgy status --env <env>` | Deployed commit, the release the customer endpoints serve and the candidate's (or the live project, or different versions), drift summary. |

Global flags: `--env`, `--json`, `--yes` (skip confirmation in interactive
mode), `--verbose`, `--config <path>`.

Every command writes human-readable text by default and, with `--json`,
exactly one JSON document on stdout when it ends (`--version` too:
`{ "version" }`; `--help` and `cgy help` stay text). A result is an object with the command's fields and
`warnings`, the warnings of the run as strings. An error is
`{ "error": { "code", "message", "hint"?, "details"? }, "result"?, "warnings" }`:
`result` is there when the command has one, such as an apply that did not
converge, or the part of an `apply` or `knowledge copy` that was done before
the failure, recorded step by step (`knowledge copy`: `done.targetDeleted`,
`done.imported`). Warnings also go to stderr in both modes; progress messages
only in text mode.

Non-interactive mode is detected when stdin is not a TTY or `CI` is set. In
that mode there are no prompts and no spinners; anything that would prompt
fails unless the required flag is given.

### Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Success (for `plan`: no changes) |
| 1 | Error (API failure, invalid input, partial apply) |
| 2 | Usage error (unknown command or flag) |
| 3 | Drift detected and not discarded |
| 4 | `plan --detailed-exitcode`: changes pending |
| 5 | Tests failed |

## 8. Lifecycle

1. **Build** in the dev environment (UI or files), then `cgy pull` on a branch.
2. **Pull request:** CI runs `validate` and `plan --env staging`; the plan is
   posted as a comment.
3. **Merge:** CI runs `apply --env staging` and `test --env staging`.
4. **Release:** after approval, CI runs `apply --env prod` (working state only),
   then `release --env prod`, or `release --env prod --from staging` to ship
   the very release tested in staging. With candidate endpoints the release
   goes to them first; after a final test against them (`test --env prod
   --candidate`), `release --env prod --promote --commit <sha>` switches the
   customer endpoints (customers see the change).
5. **Rollback** if needed: `cgy rollback --env prod`.

`cgy init --ci github` (GitHub Actions: a plan workflow, a deploy workflow
whose two production jobs wait for approval in the `production` environment
(the first releases prod's own project to the candidate endpoints, since
`--from` needs the same knowledge store `referenceId`s in both),
and a manual rollback workflow) or `--ci gitlab` (one `.gitlab-ci.yml` with
manual production jobs) writes these steps as a pipeline. Each environment's
secrets are named as the files' placeholders (`CGY_*`), scoped to the CI
environment; the jobs push the `cgy/*` tags they move. Pull request plans run
the branch's files, so they get their own CI environment (`staging-plan`) with
only staging's API key and the variables of its overrides, and run `plan
--trusted-ref <target branch>`; `staging` and `production` are for the main
branch only. The jobs install the exact cgy version that wrote the pipeline
(or `CGY_VERSION`), outside the checkout and without install scripts; GitHub
actions are pinned to a commit. Setup:
[docs/guide/pipelines.md](docs/guide/pipelines.md).
6. **Change requests** (for example from a GitHub issue) follow the same path
   from a branch, editing files directly or via dev.

## 9. Pull, conflicts and drift

**Pull** (R13):

1. Read the deployed commit of the environment (the base; see "Deployed
   commit" below).
2. Make a commit on top of the base whose resource folders hold the
   environment's actual state (built with a temporary index; the working tree
   and the branch are not touched). Overridden fields and secret variable
   names keep the base's values, so they are no change. If the tree equals
   the base's, nothing changed in the environment and pull stops here.
   With `pull.authors` (the default), this is one commit per person instead:
   every changed file belongs to a resource, and Cognigy records who changed
   each resource last (`lastChangedBy`). Flow parts (chart, nodes, flow
   settings) record no editor; changing one marks its flow as changed, so
   they get the flow's. The files are grouped by that user
   and each group is committed with the user's name and email as the author,
   and the time of their latest change as the author date, oldest first, so
   `git blame` and `git log` name who changed what in Cognigy. Deleted files
   and resources with no named user (platform changes) come last, as a
   commit by whoever runs cgy. The committer is always whoever runs cgy.
   Names come from `GET /users/{id}`; where the API key may not read users,
   pull warns once and names them `Cognigy user <id>` with an
   `<id>@users.cognigy.invalid` address (never a made-up person). Only the
   last editor of a resource is known: two people's changes to one resource
   since the deploy are attributed to the second. Project speech settings
   record no editor: their changes are unattributed. Connections are
   attributed, but their credentials are placeholders in the files, so a
   credential change is no file change.
3. Merge that commit (the last of them) into the current branch with
   `git merge` and commit the merge (fast-forward when the branch is still at
   the base). This needs a git identity (`user.name`, `user.email`). A merge
   that would change nothing (an earlier pull brought these changes in
   already) is not committed.
4. Changes in different files or lines merge automatically; overlapping edits
   become normal git conflicts: pull lists them and exits 1, and the user
   resolves and commits (or runs `git merge --abort`).

The resource folders must have no uncommitted changes. If the base is not in
the current branch, the merge brings its history in too (pull says so).

If no deployed commit is known (first pull), the branch has commits, git has an
identity and `pull.authors` is on, the actual state is committed on top of
HEAD the same way, one commit per person (step 2, with HEAD as the base), so
blame works from the first pull on; the resource folders must be clean. In
an empty repository, without an identity, with `pull.authors: false`, with
`--force` or with `--dry-run`, the actual state is written directly,
uncommitted.

**Semantic conflicts** that merge cleanly as text (for example a skill that
references a deleted tool) are caught by `validate` and by tests.

**Deployed commit** (R14): `apply` records the commit it applied in the
environment, as the **deploy record**: a lexicon named `cgy deployed <env>`
in the project (a project has no free-text field of its own; a lexicon
without entries that no Flow uses does nothing), with the description
`cgy deploy: env=<env> commit=<sha>`, or `commit=none` after uncommitted
changes were applied. One per environment name, so two environments on one
project each have theirs. The record is not a resource: `pull` does not count
it as "Not managed yet". A lexicon of the project's own with that name is taken
for the record: the first `apply` writes over its description. `apply` also
sets the tag `cgy/deployed/<env>` in the clone.

`apply` writes the record only with `--yes` (without it nothing in the
environment changes, also when there is nothing to apply), and only after
the verification passed (right after the changes with `--no-verify`).
Whether HEAD is what was deployed is decided by the resource folders and the
config file alone: other files in the repository are not deployed. Every
clone reads the files of the recorded commit, so the commit must be on a
remote: `apply` warns when no remote branch has it, and the pushed deployed
tag keeps it there also after its branch is deleted (a squash merge).
`apply` reads the record again right before it writes it: when it changed in
the meantime (another deploy recorded its commit, for example a local apply
next to the pipeline), the environment is that deploy, so `apply` leaves the
record as it is and warns (`deployRecord.skipped`). When `apply` cannot set the tag but the record names
a commit, the warning does not say that drift is unchecked: `plan`, `apply` and
`pull` use the record.

`plan`, `apply`, `pull`, `release` and `status` read the record first, with
one request. The commit it names is the deployed commit, whatever the clone's
tag says: a tag can be missing (tags not fetched) or behind (git does not move
a tag the clone already has). The tag is used only when the environment has
no record: it was last deployed by a version that set just the tag, or the
key may not read lexicons (403 or 404). When neither exists, nothing was
deployed by `cgy` yet. When the record cannot be read for another reason,
`status`, `plan` and `release --from` (which uses it only for a warning) warn
and use the tag; `apply`, `pull` and `release` stop, because a tag can be
behind. When the record cannot be written after an apply
(a warning, exit code unchanged, `deployRecord.skipped` in the JSON result),
the record stays one deploy behind until the next apply, which writes it also
when there is nothing to change.

A record that is behind (not written, or the deploy was made by a version
that only sets the tag) leaves the clone's tag ahead of it. A tag alone is
not believed: it may as well be left over from before someone applied an
older commit. When the tag points at a descendant of the recorded commit, the
environment's content decides, once, after the environment is read: of the
resources the two commits differ in, the environment has the tagged commit's
version of at least one and the recorded commit's version of none (a resource
renamed in any of the three is one resource; an override whose variables are
not set takes the environment's value, so deciding needs no deployment
secrets). Then the
tagged commit is the deployed one (`drift.recorded` names the record's), also
when other resources were changed in Cognigy since (that is drift against
it). Otherwise the record decides. Every command uses the commit decided
this way: `apply`'s check for an older or diverged commit (§7), drift,
`pull`'s merge base, `status` (`deployed`, with `deployRecord` the record's)
and `release`. The next apply records the commit it deploys.

When the recorded commit is not in the clone, `pull` merges from the clone's
tag if it has one: the last deploy the clone knows. That merge takes what was
deployed since for changes made in Cognigy, so it can take back what the
branch changed or reverted in it since, and `pull` says so. Without a tag `pull` refuses
(`pull.base_missing`). A commit that no remote has (deployed without a push,
or from a branch deleted after a squash merge) cannot be fetched: the next
apply of a pushed commit records a new one.

`pull` notices a deploy that ends while it reads the environment only by the
record: it reads the record before and after. A deploy that does not change
the record is not seen: applying the commit the record already names again
(for example with `--discard-drift`), or an apply whose record could not be
written. `pull` then may merge an export from before that deploy, for example
commit the deletion of a resource the deploy just restored. Pull again when
deploys to the environment are done.

**Drift** (R14, R15): `plan` and `apply` render the files at the deployed commit
(with the overrides in that commit's `cognigy.yaml`) and compare them with the
actual state, exactly as `plan` compares the current files. Every resource that
differs was changed, created, deleted or renamed in the environment since the
deploy and is reported per resource.

Drift blocks `apply` (exit code 3, before any change) only where applying would
undo it: the resource also differs between the current files and the
environment, and `apply` would change it. A change that was pulled into git
already does not block, and the next `apply` moves the record and the tag past it. Pulled into
git means the current files match the environment for that resource, or a
commit since the deployed commit, in HEAD's history, matched it (the last 50
such commits that touch the resource's files are checked). The second covers a
pull merged with changes made in git, a resolved conflict or other edits to the
same resource: `apply` then changes the resource on top of the Cognigy change,
not over it, and reports it as `merged` with that commit. A change made in
Cognigy after that pull blocks again. A squash merge drops the pull's commit
from the history; pull again on the target branch, or use `--discard-drift`. Resolve blocking drift by pulling the change into
git (`cgy pull --env <env>` on a branch) or by applying with `--discard-drift`.

Without a deployed commit drift is not checked, and `plan` says so with the
reason: nothing was deployed by `cgy` yet (no record and no tag); the last
apply deployed uncommitted changes; or the record names a commit that is not
in the clone (a shallow clone, or a commit that was not fetched). `apply` says so too when it changes or deletes resources that
exist in the environment, with how many (a warning; `drift.checked: false`,
the reason and the numbers in its JSON result, and in the details of the
`apply.not_confirmed` error when `--yes` is missing; errors thrown before the
plan is shown, such as `apply.endpoint_delete`, do not carry them), and applies: a first deploy into a project
that already has resources (an LLM and its connection, say) has no deployed
commit either. CI must fetch the full history, so that the deployed commit is
in the clone. The generated pipelines push the moved tag
(`git push -f origin cgy/deployed/<env>`): it keeps the deployed commit on the
remote, where every clone fetches it, and it is the base for an environment
without a record.

**Flows** are stored one node per file with explicit parent / next references,
and canvas positions in a separate `layout.yaml`, so independent edits rarely
conflict.

## 10. Architecture

TypeScript on Node.js 24, ESM.

| Layer | Responsibility |
| ----- | -------------- |
| `src/commands` | Argument parsing, output mode, mapping errors to exit codes. No business logic. |
| `src/engine` | Load desired state, read actual state, compute and execute plans, drift. |
| `src/resources/<type>` | One module per resource type, implementing `ResourceModule`. |
| `src/api` | Typed client for the Cognigy REST APIs: auth, retries, backoff, paging. The only place that does HTTP. |
| `src/project` | `cognigy.yaml`, overrides, placeholders, git operations (tags, merge, working-tree checks), and the files `init` writes from templates (pipelines, the skill for AI coding clients). |
| `src/output` | Human, JSON and Markdown renderers. |

```ts
interface ResourceModule<T> {
  type: string;                       // e.g. "agent"
  dependsOn: string[];                // resource types this one references
  list(env: Env): Promise<RemoteRef[]>;
  read(env: Env, ref: RemoteRef): Promise<T>;
  normalize(resource: T): T;          // strip volatile fields, stable order
  toFiles(resource: T): FileSet;
  fromFiles(files: FileSet): T;
  diff(desired: T, actual: T): Change[];
  create(env: Env, resource: T): Promise<RemoteRef>;
  update(env: Env, ref: RemoteRef, resource: T): Promise<void>;
  delete(env: Env, ref: RemoteRef): Promise<void>;
}
```

Rules:

- Library code never calls `process.exit` or writes to stdout directly; it
  throws typed errors and returns results.
- All HTTP goes through `src/api`.
- Applies run sequentially in dependency order (deletes in reverse order).
  Partial failure stops the run, reports what was applied, and exits 1.

### Deploy path

Decided in [ADR 0001](docs/decisions/0001-deploy-mechanism.md):

1. **Build:** read the resource files, assign fresh package-local ids, and
   write a package zip. Endpoints and connection credentials are not
   packaged.
2. **Plan:** upload the package, read the import preview, combine it with API
   reads for deletes, endpoints and drift.
3. **Apply:** first create the locales the files have and the environment lacks (name and
      `nluLanguage`, through the API). The import maps a locale the project
      lacks onto its primary one, which would put that locale's texts into
      the primary locale. Existing locales are not changed and none is deleted.
      Then:
   1. Build a package from the resources to create or update only (plus
      locales for the mapping). Existing connections are never imported.
      New connections are imported first, in a package of their own and
      without credentials (the import decrypts credential fields with the
      exporting installation's key), and get their credentials through the
      API before the rest is imported: importing an LLM checks that its
      connection works.
   2. Upload it, read its resources from the project graph, and merge with
      `replace` for every resource that already exists (matched by
      `referenceId`) — never `re-identify`, which imports a renamed copy and
      relinks references to it.
   3. Re-save the Code nodes of imported flows so the platform compiles them
      (R17).
   4. Set connection credentials: required for new connections (step 1);
      for existing ones whenever all their variables are set (rotation);
      otherwise kept.
   5. Set `project/settings.yaml` through the API when it changed (packages
      do not carry project settings): after the imports, so the LLMs it
      names exist.
   6. Delete removed resources: agents, skills, tools, MCP servers, personas,
      flows, LLMs, connections (ADR 0001 F4). Locales and project settings
      are never deleted.
   7. Tag the commit (or remove the tag, when uncommitted changes were
      deployed), verify with a second export, then record the commit in the
      environment (or that it is not a commit): only when nothing is left
      to apply, so a deploy that did not converge does not move the base
      every clone shares.
   Before step 1, drift that the apply would undo stops it (§9).
   Endpoints go through the REST API, matched by name: created or updated
   after the import (secrets of new endpoints are required; a secret whose
   variable is not set keeps its current value), and deleted before the
   agents and flows they serve. `entrypoint` (which project or release
   snapshot an endpoint serves), `overrideSnapshotConnections` and
   `URLToken` are never written to files or sent: releases set the first two,
   and the URL stays the same.
4. **Pull** is the reverse: export by agent (dependencies included),
   normalize (map package-local ids to stable keys, strip volatile and
   server-computed fields), write files.

## 11. Testing

- **Unit tests** for every module, using recorded API responses.
- **Round-trip tests** per resource type against a real test environment:
  pull → delete remotely → apply → pull again → no diff.
- **CLI tests** run the built binary and assert output and exit codes.
- Integration tests read credentials from environment variables and are skipped
  when they are not set.

## 12. Milestones

| # | Milestone | Done when |
| - | --------- | --------- |
| M0 | Groundwork: deploy mechanism decided, API specs in repo, test environments | One agent deploys from files into an empty project |
| M1 | Skeleton: commands, config, API client, errors, output, CI | `init`, `validate`, `status` work with correct exit codes |
| M2 | Engine and first resources: agents, personas, skills, tools, LLMs, connections | Round trip into an empty project with no diff |
| M3 | MCP servers, flows, endpoints, drift, three-way pull | A full sample project round-trips; UI changes show as drift |
| M4 | Releases and tests: snapshots, endpoint switching, rollback, `test` | A failing scenario fails the run; rollback restores the previous release |
| M5 | Pipeline templates, sample project, docs, container image | A new user sets up a pipeline from the docs alone |

M5's sample project is `examples/acme-support` (built from a test project's
agent, plus a knowledge store in git, a candidate endpoint and scenarios);
`test/integration/sample.mjs` runs it through the pipeline's commands into two
new projects. The guides are `docs/guide/getting-started.md` and
`docs/guide/pipelines.md`.
The container image (M5) is built from the `Dockerfile` on every pull request
that touches it and pushed to `ghcr.io/cognigy/cgy` for every release:
`<version>`, `<major>.<minor>` while on 0.x, `<major>` from 1.0, and
`latest`. It has Node.js, git (any checkout counts as safe) and `cgy`, and no
entrypoint, so CI systems run their own shell in it.

## 13. Open questions

Answered by the M0 spike, see
[ADR 0001](docs/decisions/0001-deploy-mechanism.md) for evidence.

1. **Deploy mechanism — decided: hybrid.** Packages built by the CLI create
   and update resources (import with `replace`); the REST API handles
   deletes, endpoints, drift checks, snapshots, Simulator and preview
   projects. The CLI compiles TypeScript itself (R17).
2. **Stable identity — yes, through packages.** Package import keeps every
   `referenceId`; re-import matches by `referenceId`. Creating through the API
   assigns new ones, so the API is not used for creating resources that
   already have an identity in git. No ID map needed. Endpoints have no
   `referenceId` and are matched by name (R18).
3. **Snapshots and agents — yes.** Snapshots include current-model agents;
   an endpoint switched to a snapshot (`entrypoint`) serves it while the
   project changes, and switching back is a rollback. The URL stays the same.
4. **Scenarios across projects — yes, with a blocker.** Scenarios are created
   per project through the Simulator API from the same definition (stored
   without a target), runs choose agent and project-or-snapshot at run time,
   and results are machine-readable. Blocker: in the Simulator the agent made no
   tool calls, while the same message worked through the REST endpoint — to be
   fixed on the platform before `cgy test` can gate tool-using agents.
5. **Change detection — partly.** Every resource has a last-changed
   timestamp, but no-op saves bump it and changes do not propagate to parent
   resources. Use it to skip unchanged resources; compare content otherwise.
6. **Preview environments — yes, in scope (R19).** Create + deploy + first
   answer took 37 s. Needs REST project create/delete and a key with those
   rights.

A full round trip (files → locally built package → new project → files) is
identical, see ADR 0001 F1, and is checked by
`test/integration/roundtrip.mjs`: pull, `cgy apply` into a new empty project,
pull again with no diff; then each resource type (agent, skill, tool, persona,
flow, connection, LLM) is deleted remotely and restored by `apply`. Remaining: the Simulator with working tool calls
(platform fix) and a source for the platform version.

7. **Knowledge in git — decided.** `cognigy.yaml` lists the stores managed in
   git (`knowledge.stores`: names, or `all`; none by default). A managed
   store is a folder of CTXT files, one per source, which Cognigy can hold
   exactly: it keeps only chunks, never the original files or URLs. Apply
   creates stores through the API and uploads each source's CTXT; the
   platform chunks and embeds it. Agents refer to stores by name, resolved
   per environment (stores created through the API get their own
   `referenceId`). Stores not in git are copied between environments with
   `cgy knowledge copy` (by package, vectors included). The Generative AI
   settings are a project file applied first. The API behaviour this relies
   on is in [the API notes](docs/reference/cognigy-api-notes.md).

## 14. Decisions

| Date | Decision |
| ---- | -------- |
| 2026-11-28 | Deploy with CLI-built packages plus the REST API ([ADR 0001](docs/decisions/0001-deploy-mechanism.md)). |
| 2026-11-28 | The platform compiles code; `cgy` re-saves changed Code nodes after import until import compiles (R17). |
| 2026-11-28 | Integration tests run against the trial environment, in projects prefixed `cgy-`. |
| 2026-11-28 | 1.0 covers current-model agents, personas, skills, tools, MCP servers, LLMs, connections, knowledge store configuration, flows and endpoints. Legacy AI Agents stay with the earlier CLI. |
| 2026-11-28 | Supported platform versions: the current release line only. `cgy` reads the platform version on connect and refuses older versions with a clear message. Revisit before 1.0. |
| 2026-11-28 | Credentials reach each environment through the API from CI secrets, never through packages. |
| 2026-11-28 | Environments are usually separate installations; same-installation projects are also supported. |
| 2026-11-28 | Development releases are prereleases from `main` (`x.y.z-beta.n`); final releases come from the `release` branch. |
| 2026-11-28 | Published publicly on npm as `@cognigy/cli` under the Cognigy Commercial License, like the earlier CLI. |
| 2026-12-16 | Developed in the public repository `Cognigy/cgy` and published on npm as `@cognigy/cgy` (replaces `@cognigy/cli`); the first public version is 0.1.0. |
| 2026-12-17 | Releases come from `main` only, without prereleases (replaces the beta channel and the `release` branch of 2026-11-28): every `feat`/`fix` merged is published to npm with provenance (trusted publishing), and `CHANGELOG.md` and the version are committed back. The tarball carries `npm-shrinkwrap.json`. Releasing: `docs/releasing.md`. |
