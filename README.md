# NiCE Cognigy CLI

> **Status: in development (beta).** Commands and file formats may change
> until 1.0. [SPEC.md](SPEC.md) is the full design; this README describes
> what works today.

The NiCE Cognigy CLI (`cgy`) makes a git repository the home of a NiCE Cognigy
project. Pull what you build in Cognigy into readable files, review changes in
pull requests, and deploy any commit to dev, staging and production from your
CI/CD pipeline, with a preview of every change first.

```bash
cgy pull --env dev                  # bring changes made in Cognigy into your branch
cgy add skill refunds --agent support   # or add resources as files
cgy validate                        # offline checks
cgy plan --env staging              # see what would change
cgy apply --env staging --yes       # make staging match the current commit
cgy test --env staging              # run the Simulator scenarios (exit 5 if one fails)
cgy release --env staging --yes     # snapshot the commit and switch the endpoints to it
cgy rollback --env staging --yes    # back to the previous release
cgy knowledge copy faq --from dev --to staging --yes   # copy a knowledge store
```

## Contents

- [Why](#why)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Configuration: cognigy.yaml](#configuration-cognigyyaml)
- [Project layout](#project-layout)
- [Commands](#commands)
- [Adding resources with `cgy add`](#adding-resources-with-cgy-add)
- [AI coding clients](#ai-coding-clients)
- [Knowledge](#knowledge)
- [Secrets](#secrets)
- [Deploying: plan and apply](#deploying-plan-and-apply)
- [Pulling changes made in Cognigy](#pulling-changes-made-in-cognigy)
- [Drift: changes made in Cognigy](#drift-changes-made-in-cognigy)
- [Releases and rollback](#releases-and-rollback)
- [Tests](#tests)
- [CI/CD example](#cicd-example)
- [Output and exit codes](#output-and-exit-codes)
- [What is not there yet](#what-is-not-there-yet)
- [Relationship to the earlier Cognigy CLI](#relationship-to-the-earlier-cognigy-cli)
- [Contributing](#contributing)

## Why

- **Git is the source of truth.** What is in the repo is what gets deployed,
  including deletions.
- **One repo, many environments.** The same files go to every environment,
  with per-environment overrides.
- **Reviewable changes.** Prompts and instructions are Markdown, configuration
  is YAML, code is TypeScript: diffs read like any other code change.
- **No secrets in git.** Credentials come from environment variables, for
  example your pipeline's secret store.

## Installation

Node.js 24 or later:

```bash
npm install --global @cognigy/cgy
cgy --version
```

While cgy is on 0.x, a minor version may change commands or output: pin
`@cognigy/cgy@0.1` (or an exact version) in scripts. The pipelines `cgy init
--ci` writes install the exact version that wrote them.

From source:

```bash
git clone https://github.com/Cognigy/cgy.git
cd cgy
npm ci
npm run build
npm link            # makes `cgy` available on your PATH
```

### Container image

For CI systems without Node.js, each release is also an image
(`ghcr.io/cognigy/cgy:<version>`, `:<major>.<minor>` while on 0.x, `:<major>`
from 1.0, and `:latest`). It has `cgy` and git; run commands in the checkout:

```bash
docker run --rm -v "$PWD:/work" -e CGY_STAGING_API_KEY ghcr.io/cognigy/cgy:0.1 cgy plan --env staging
```

### Behind a corporate proxy

`cgy` runs on Node.js, which uses a proxy and extra certificates only when
told to:

```bash
export NODE_USE_ENV_PROXY=1                      # use HTTPS_PROXY / NO_PROXY
export HTTPS_PROXY=http://proxy.example.com:8080
export NODE_EXTRA_CA_CERTS=/etc/ssl/corp-ca.pem  # a company CA, if TLS is inspected
```

## Quick start

You need an API key for your Cognigy installation (in Cognigy: *My Profile →
API Keys*) and the ID or name of the project.

```bash
mkdir support-agent && cd support-agent
git init

# Create cognigy.yaml with a first environment called "dev", the resource
# folders and a skill that tells AI coding clients how to work with cgy.
cgy init --base-url https://api-trial.cognigy.ai --project-ref "Support"

# The API key is read from CGY_<ENV>_API_KEY, never from a file in git.
export CGY_DEV_API_KEY=...

cgy status --env dev     # check the connection
cgy pull --env dev       # write the project's resources into files
git add . && git commit -m "Initial pull"
```

In a repository that already has commits, `cgy pull` commits the files itself
(as the Cognigy users who last changed each resource), so the
`git add`/`git commit` step finds nothing to do.

From here, change things in Cognigy and `cgy pull` them, or change the files
and `cgy apply` them. `cgy plan` always shows the difference first.

No project at hand? [examples/acme-support](examples/acme-support/) is a
complete one (an agent with skills, tools, Flows, a knowledge store in git and
Simulator scenarios). The [getting started guide](docs/guide/getting-started.md)
goes from an empty repository to a pipeline that deploys to production.

## Configuration: cognigy.yaml

`cognigy.yaml` sits at the root of the repository. `cgy` finds it in the
current directory or the nearest parent, like git does; `--config <path>`
points elsewhere.

```yaml
version: 1
project: support

environments:
  dev:
    baseUrl: https://api-dev.example.com
    projectRef: "5f8e3c2a1b4d6e7f8a9b0c1d"   # project ID or name
    apiKey: ${env:CGY_DEV_API_KEY}
  staging:
    baseUrl: https://api-staging.example.com
    projectRef: support-staging
    apiKey: ${env:CGY_STAGING_API_KEY}
  prod:
    baseUrl: https://api.example.com
    projectRef: support-prod
    apiKey: ${env:CGY_PROD_API_KEY}
    protected: true      # never applied with uncommitted changes, or from a commit without the deployed one in its history

overrides:
  prod:
    llms/main/llm.yaml:
      modelType: gpt-4o
    endpoints/webchat/endpoint.yaml:
      active: false
```

- **Environments** are usually separate installations, each with its own
  `baseUrl`, but can also be different projects on the same installation.
- **`--env <name>`** selects the environment; `CGY_ENV` sets a default.
- **`apiKey`** must be a single `${env:NAME}` placeholder. A literal key is
  rejected.
- **Overrides** replace top-level fields of a resource file for one
  environment. Override values may use `${env:…}` placeholders. `cgy pull`
  keeps the values already in the files for overridden fields, so pulling
  from prod does not overwrite dev's settings.
- Unknown keys are errors, so typos do not go unnoticed.

## Project layout

```
cognigy.yaml
agents/<name>/agent.yaml               settings
agents/<name>/instructions.md          long text as Markdown next to the YAML
agents/<name>/description.md
personas/<name>/persona.yaml
skills/<name>/skill.yaml
skills/<name>/instructions.md
tools/<name>/tool.yaml
mcp-servers/<name>/mcp-server.yaml
llms/<name>/llm.yaml
connections/<name>/connection.yaml     credentials as ${env:CGY_CONNECTION_<NAME>_<FIELD>}
flows/<name>/flow.yaml
flows/<name>/chart.yaml                how the nodes are connected
flows/<name>/nodes/<label>-<id>.yaml   one file per node
flows/<name>/code/<label>-<id>.ts      Code node source
endpoints/<name>/endpoint.yaml         secrets as ${env:CGY_ENDPOINT_<NAME>_<FIELD>}
endpoints/<name>/transformer.ts        the endpoint's transformer
project/locales/<locale>.yaml
project/settings.yaml                  Generative AI (LLM per use case) and Knowledge AI settings
knowledge-stores/<name>/store.yaml     stores in knowledge.stores, with one .ctxt file per source
tests/scenarios/<name>.yaml            Simulator scenarios for cgy test
.claude/skills/cgy/SKILL.md            for AI coding clients (not a resource); also in .agents/skills/cgy/
```

- Every YAML file starts with `$kind:`, the resource type. Other keys are
  sorted, so pulling twice gives no diff.
- Long text and code live in their own files and are referenced as
  `{ $file: instructions.md }`.
- Resources refer to each other by `referenceId`, which stays the same in
  every environment. Internal IDs, timestamps and author fields are never
  written.
- Knowledge stores are the exception: each environment's store has its own
  `referenceId`, so agents refer to them by name
  (`knowledgeStore:Returns FAQ`). `apply` uses the store with that name in the
  target environment and stops before any change if it has none. Keep store
  names unique per project.
- Folder names follow the resource's name. Renaming a resource (its `name`
  and its folder) is applied as a rename, not as a delete and a create.
- `cgy pull` owns the resource folders: files for resources that no longer
  exist in the environment are removed.

## Commands

| Command | What it does |
| ------- | ------------ |
| `cgy init` | Create `cognigy.yaml` with one environment, the resource folders, `.gitignore` entries for `.env` files and a skill for [AI coding clients](#ai-coding-clients) (`--no-ai-skill`: without it). `--base-url`, `--project-ref`, `--project`, `--force`; `--ci github\|gitlab` also writes a pipeline. In a project that has `cognigy.yaml`, `--ci` and `--ai-skill` write only those files. |
| `cgy validate` | Check `cognigy.yaml`, every resource file and the references between them, without contacting Cognigy. Warns about `TODO:` text left by `cgy add` and about unset variables. |
| `cgy status` | Show the environment: the project, the commit last deployed to it, the release customers (and the candidate) get, the git state, and what was changed in Cognigy since the deploy (drift). |
| `cgy pull` | Bring the environment's resources into the files: merges the changes made in Cognigy since the last deploy into your branch (see [Pulling](#pulling-changes-made-in-cognigy)). `--force` writes the environment over the files instead; `--dry-run` shows what differs. |
| `cgy add <type> <name>` | Add a skill, agent, persona, tool, flow or MCP server as files, with every field the platform expects. See below. |
| `cgy plan` | Dry run of `apply`: compares the files with the environment, like `git diff`, and lists what `apply` would create, update, rename and delete. It also shows what changed in Cognigy since the last deploy (drift). Changes nothing. `--format text\|markdown`, `--detailed-exitcode` (exit 4 when there are changes, 3 when applying would undo changes made in Cognigy, for CI), `--trusted-ref <ref>` (for pull request jobs: stop, before the API key is read, when the environment's `baseUrl`, `apiKey` or `projectRef` differ from `cognigy.yaml` at that git ref). |
| `cgy apply` | Make the environment match the files. Shows the plan and needs `--yes` to make changes. Refuses to undo changes made in Cognigy unless `--discard-drift`. Warns when the commit is older than the deployed one or on another branch without it, and refuses it for protected environments unless `--allow-older`. In a protected environment it deletes endpoints only with `--delete-endpoints`. `--no-verify` skips the check afterwards. |
| `cgy build` | Write the package that `apply` would import (`--out <file>`), for inspection. |
| `cgy knowledge copy` | Copy a knowledge store from one environment to another, content and embeddings included. See [Knowledge](#knowledge). |
| `cgy release` | Snapshot the deployed commit and switch the endpoints to it, or the candidate endpoints first; `--promote` then switches the customer endpoints; `--from <env>` ships another environment's release. See [Releases](#releases-and-rollback). |
| `cgy rollback` | Switch the endpoints back to the previous release (or `--to <commit>`). |
| `cgy test` | Run the Simulator scenarios in `tests/scenarios` (`--candidate`: against the candidate's release); exit 5 when one fails. See [Tests](#tests). |

Global options: `--env <name>`, `--json`, `--yes`, `--verbose`,
`--config <path>`. Every command runs without prompts when stdin is not a
terminal or `CI` is set. `cgy <command> --help` lists all options.

## Adding resources with `cgy add`

`cgy add` writes new resources as files with a fresh `referenceId` and every
field the platform expects, so they deploy with `cgy apply` like any other
change. Starter text is marked `TODO:` (`// TODO:` in code); `cgy validate`
warns until you replace it.

```bash
# A skill, attached to an agent. The name becomes lowercase-with-hyphens.
cgy add skill "Order Tracking" --description "Use when the customer asks where an order is" --agent support

# An agent, using the project's persona and LLM (or name them).
cgy add agent "Billing" --role "Billing specialist" [--persona <p>] [--llm <l>] [--voice]

# A brand persona; its voice settings are copied from an existing persona.
cgy add persona "Acme"

# A tool that runs a Flow. Each --param is an argument the agent fills in.
# Without --flow it also adds the Flow: Start → Code → Tool Result → End.
cgy add tool lookup_order --description "Look up an order by its number" \
  --param "order_id:The order number" --agent support

# A Flow on its own: a tool Flow, or a pre-turn hook for an agent.
cgy add flow "Prepare Turn" --type pre-turn --agent support

# An MCP server. Headers are plain and stored in git; credentials go in a
# connection (--auth oAuth2 or customHeader --connection <c>).
cgy add mcp-server "Order API" --url https://mcp.example.com/mcp --header "X-Tenant:acme"
```

`--agent`, `--persona`, `--llm`, `--flow` and `--connection` take a folder name or a resource
name. Other kinds of tool (HTTP request, knowledge search, …) and the tools
of an MCP server (*Discover tools*) are easiest to create in Cognigy and
`cgy pull`.

## AI coding clients

`cgy init` also writes a skill that tells an AI coding client how to work on
the project with `cgy`, in one page: the loop (pull, edit, validate, plan,
commit, pull request), the file layout, the exit codes and the rules it must
keep. Open the project directory in the client and ask; nothing is installed
globally.

```
.claude/skills/cgy/SKILL.md     Claude Code
.agents/skills/cgy/SKILL.md     Codex, Gemini CLI (GitHub Copilot and Cursor read either)
```

- Both files have the same text, in the
  [Agent Skills](https://agentskills.io/specification) format. They are not
  resources: `skills/` in the project root holds your agents' skills, and
  `cgy` never pulls, plans or deploys the dot-folders. Commit them once.
- The rules in it: never read or commit `.env` files or API keys; pull before
  editing; stop when a command reports drift; never `--discard-drift`,
  `--allow-older`, `--delete-endpoints`, `--force` or `--no-verify` on its
  own initiative; `apply`, `release`, `rollback` and `knowledge copy` only
  when you asked for that change in that environment, and never against a
  protected environment, even when you ask: that goes through a pull request
  and the pipeline. These are instructions to the client, not a technical
  barrier: keep production keys out of the shell you run a client in.
- `cgy init --no-ai-skill` leaves it out. An existing file is kept, so you
  can add your team's own rules to it.
- `cgy` writes and keeps the two copies separately. If you edit one, make the
  same edit in the other: GitHub Copilot and Cursor read both folders and
  would otherwise load two different skills named `cgy`.
- In a project that has `cognigy.yaml`, `cgy init --ai-skill` writes only the
  skill. After upgrading `cgy`, refresh it with `cgy init --ai-skill --force`
  (this overwrites your edits).

## Knowledge

Knowledge you write yourself (FAQs, policies) can live in git. List the stores
in `cognigy.yaml`:

```yaml
knowledge:
  stores: [Returns FAQ]      # or: all
```

`cgy pull` then writes each store as a folder with one
[CTXT](https://docs.cognigy.com/ai/agents/develop/knowledge-ai/knowledge-source/text-formats/ctxt)
file per source:

```
knowledge-stores/returns-faq/store.yaml      name, description, language, sources
knowledge-stores/returns-faq/returns.ctxt    the source's chunks, separated by blank lines
```

```
`version: 1`
`tags: [returns]`

Refunds take 5 days.
`url: https://acme.com/returns`

Exchanges are free within 30 days.
```

- Edit the CTXT files (a blank line starts a new chunk; `` `key: value` ``
  lines at the end of a chunk are its metadata), add sources or whole stores,
  and `cgy apply`: it creates the stores, uploads new and changed sources and
  removes deleted ones. Cognigy chunks and embeds them; agents that use a new
  store are deployed after it exists.
- The project needs a Knowledge Search (embedding) model in
  `project/settings.yaml`.
- `pull` warns about chunks CTXT cannot hold exactly (for example a chunk
  with a blank line, which becomes two): they change on their first deploy.

Knowledge stores that are maintained in Cognigy (scraped websites, uploaded
documents) are copied between environments, not kept in git:

```bash
cgy knowledge copy "Help Center" --from dev --to staging          # shows what it replaces
cgy knowledge copy "Help Center" --from dev --to staging --yes    # copies
```

- The copy takes every source, chunk and embedding along; nothing is ingested
  again. The target store becomes an exact copy.
- Both environments must use the same embedding model for Knowledge Search.
- A store of that name created by hand in the target is deleted first.

## Secrets

Secrets never go into git. They appear in files as `${env:NAME}`
placeholders, resolved from environment variables when `cgy` runs:

| Secret | Variable |
| ------ | -------- |
| API key of an environment | `CGY_<ENV>_API_KEY` (as written in `cognigy.yaml`) |
| Connection credentials (LLM API keys, …) | `CGY_CONNECTION_<NAME>_<FIELD>`, e.g. `CGY_CONNECTION_OPENAI_APIKEY` |
| Endpoint secrets (tokens, passwords, API keys in its settings) | `CGY_ENDPOINT_<NAME>_<FIELD>` |

- `cgy pull` writes placeholders, never values, and keeps the variable names
  already in the files.
- A **new** connection or endpoint needs all its variables; `apply` stops
  before changing anything if one is missing.
- For an **existing** connection or endpoint, credentials are only changed
  when their variables are set, so rotating a key is: set the variables, run
  `apply`. Otherwise the values in the environment are kept. `apply` lists
  the connections it will set with the plan ("Credentials to set") and needs
  `--yes` for them, also when there is nothing else to apply. With `--json`
  the list is in the error (`error.details.credentialsToSet`).
- `cgy validate --env <name>` lists the variables an environment needs.
- For local work, keep them in a `.env` file (gitignored by `cgy init`) and
  load it, for example with `node --env-file` or your shell.

## Deploying: plan and apply

`cgy plan --env staging` is a dry run of `apply`: it shows the difference
between your files (with staging's overrides) and what is in staging, without
changing anything. It compares them with staging rendered exactly as
`cgy pull` would write it:

```
Plan for 'staging' (Support Staging):
  + skills/order-tracking
  ~ agents/support  (agent.yaml, instructions.md)
  > tools/lookup -> tools/lookup-order  (tool.yaml)
  - personas/old-brand
1 to create, 1 to update, 1 to rename, 1 to delete, 14 unchanged.
No drift since the deploy of 3f2c1ab (2026-11-28).
```

`cgy apply --env staging --yes` then:

1. Stops before any change if it would undo a change made in Cognigy since
   the last deploy (see [Drift](#drift-changes-made-in-cognigy)).
2. Creates the locales (languages) in `project/locales` that the
   environment does not have yet. Existing locales are not changed.
3. Imports the resources to create or update as a package, replacing
   existing ones in place (matched by `referenceId`). New connections come
   first and get their credentials before the LLMs that use them.
4. Re-saves the Code nodes of imported Flows, so the platform compiles them.
   A Code node that does not compile stops the apply (exit 1) and is named
   in the error, so a pipeline does not test or release it.
5. Sets connection credentials from the environment.
6. Creates, updates and deletes endpoints through the API (they cannot be
   packaged).
7. Deletes resources that are no longer in the files, in a safe order.
   Locales and project settings are never deleted.
8. Tags the commit `cgy/deployed/<env>` when the resource folders and
   `cognigy.yaml` (or the file given with `--config`) have no uncommitted
   changes (other files in the repository do not matter). Deploying uncommitted changes removes the tag instead: the
   environment then matches no commit.
9. Plans again and fails if anything is left to apply.
10. Records the commit in the environment (the deploy record, see
    [Drift](#drift-changes-made-in-cognigy)): only with `--yes`, and only
    when nothing is left to apply. After uncommitted changes to the resource
    folders or `cognigy.yaml` it records that what is deployed is not a
    commit. It warns when the commit is not on a remote: push it, other
    clones need it. When another deploy recorded its commit while this
    apply ran, it leaves that record alone and warns.

`apply` checks references between resources before any change and stops on
the first failure, reporting what it did.

## Pulling changes made in Cognigy

`cgy pull --env dev` brings what was built in Cognigy into your branch. With a
deployed commit (after the first `apply`), it is a **three-way merge**: the
environment's changes since the deployed commit are merged with git into your
branch, and the merge is committed.

```
Merged the changes in 'Support' (dev) since the deploy of 3f2c1ab: 1 added, 2 changed, 0 removed.
Committed as the people who made the changes in Cognigy: Jane Doe (2 files), Max Muster (1 file).
```

- **Who changed what:** the changes are committed as the Cognigy users who
  made them: one commit per person, with their name and email as the author,
  so `git blame` and `git log` show who changed a file in Cognigy. Cognigy
  records only the last person to change a resource, so if two people changed
  the same resource, the second one gets the commit. Changes to flow nodes,
  charts and flow settings go to the flow's last editor (Cognigy records
  none for them). Deleted files, and the project's speech settings (no
  editor recorded), are committed as you. If the API key can't read users, the commits name the
  Cognigy user ID instead and pull warns. To commit everything as yourself,
  set `pull.authors: false` in `cognigy.yaml`:

  ```yaml
  pull:
    authors: false
  ```
- Changes in different files, or different lines of a file, merge
  automatically: edits made in git since the deploy survive.
- The same lines changed on both sides are a normal **git conflict**. `pull`
  lists the files and exits 1; resolve them and `git commit`, or
  `git merge --abort`.
- Fields overridden for the environment in `cognigy.yaml` keep the values in
  the files.
- The resource folders must have no uncommitted changes, and git needs a
  `user.name` and `user.email` (pull commits the merge).
- Pulling again before anything else changed commits nothing: the branch
  has the changes already.
- Without a deployed commit (the first pull), `pull` commits the environment's
  state on top of your branch the same way, by author, so blame works from
  the start. In an empty repository, without a git identity, with
  `pull.authors: false`, or with `--force`, it writes the files and commits
  nothing.
- When the environment was deployed from a commit your clone does not have,
  `git fetch` and pull again. If your clone has a `cgy/deployed/<env>` tag,
  `pull` merges from that older deploy and warns: the merge then also brings
  in what was deployed since, so check it. Without the tag `pull` stops
  (`pull.base_missing`) instead of writing the environment's state over your
  branch. A commit that no remote has (it was deployed without a push, or
  its branch was deleted after a squash merge) cannot be fetched: apply a
  pushed commit, which records a new one.
- A deploy that ends while you pull is noticed: `pull` reads the environment
  again, and stops (`pull.deploy_in_progress`) when it keeps changing.

## Drift: changes made in Cognigy

`apply` records the commit it applied in the environment itself: the **deploy
record**, a lexicon named `cgy deployed <env>` in the project, whose
description holds the commit. Every clone and every pipeline reads the same
record, so nobody has to keep a tag current. Leave the lexicon alone: without
it `cgy` falls back to your clone's `cgy/deployed/<env>` tag, which `apply`
also sets. The API key needs the right to read and write lexicons; with a key
that lacks it, `apply` warns after each deploy and the tag is the base, as in
versions before the record. `apply` writes the record only with `--yes` and
only after the deploy was verified.

Push what you deploy. The record names a commit, and every other clone reads
that commit's files: `apply` warns when no remote branch has it. Push the
`cgy/deployed/<env>` tag too (`apply` prints the command, the generated
pipelines do it): the tag keeps the commit on the remote after its branch is
deleted.

`plan` and `apply` compare the deployed commit's files with the environment:
whatever differs was changed, created, deleted or renamed in Cognigy since
the deploy.

```
Changed in Cognigy since the deploy of 3f2c1ab (2026-11-28):
  ! skills/refunds  changed, apply would undo it
  ! personas/acme  deleted, apply would undo it
2 would be overwritten: pull them into git (cgy pull) or apply with --discard-drift.
```

- **Drift that `apply` would undo blocks it** (exit 3, nothing changed). Either
  keep the change: `cgy pull --env <env>` on a branch (it merges and commits),
  merge the branch and apply that; or overwrite it: `cgy apply --discard-drift`.
- **Drift already pulled into git does not block** (`apply keeps it`): the files
  already match the environment, and the next apply moves the record past it.
- **The same after a merge.** If the resource was also changed in git, pull
  merges the two (or leaves a conflict to resolve and commit). Apply then
  changes the resource, but on top of the Cognigy change, so it is not
  blocked: `apply keeps it (merged in 1a2b3c4)`, naming the pull's commit. A
  change made in Cognigy after that pull blocks again. A squash merge drops
  that commit from the history: pull again on the target branch.
- `plan --detailed-exitcode` exits 3 when applying would undo drift (before 4
  for pending changes), so CI can flag it on the pull request.
- `cgy status` lists the drift too.
- **Your clone needs the deployed commit, not the tag.** After someone else
  (or the pipeline) deploys, a `git fetch` is enough. A `cgy/deployed/<env>`
  tag that is missing or behind does not matter while the environment has its
  record. Only for an environment without one (last deployed by a version
  that set just the tag) the tag is the base, and `plan` says so: then fetch
  it with `git fetch --tags --force`.
- Drift is not checked, and `plan` says why, when nothing was deployed by
  `cgy` yet (a first deploy), when the last apply deployed uncommitted
  changes, or when the recorded commit is not in your clone (a shallow clone:
  `git fetch --unshallow`). `apply` then cannot tell a change made in Cognigy
  from one made in git: it warns with the number of resources in the
  environment it overwrites and deletes (`drift.checked: false` and the
  numbers with `--json`, also in the `apply.not_confirmed` error when `--yes` is missing), and
  applies. To see what was changed there, pull on a separate branch and
  compare: without a deployed commit a pull does not merge, it replaces the
  files with the environment's state. When the reason is a recorded commit
  your clone lacks, fetch it and run again. In CI, fetch the full history
  (`fetch-depth: 0`), as in the example below. The generated pipelines also
  push the tag after each apply: that keeps the deployed commit on the
  remote.
- When the deploy record cannot be read (an API error), `status`, `plan` and
  `release --from` warn and compare with your clone's tag; `apply`, `pull`
  and `release` stop.
- `pull` notices a deploy that ends while it runs by the record. Re-applying
  the commit the record already names (for example with `--discard-drift`)
  does not change it: pull again after such a deploy.
- When the record is behind your clone's tag (a deploy by a cgy version
  without the record, or a record that could not be written), the tag counts
  if the environment has that commit's changes. `plan`, `status` and `pull`
  say so, and every command uses that commit: a protected environment still
  refuses a commit older than it, and `pull` merges from it. The next `apply`
  records the commit it deploys.
- With no resource changes, `apply` still moves the tag and the deploy record
  to HEAD (the environment's resources match that commit), but not when HEAD
  does not contain the deployed commit, such as another branch with the same
  resource files, or when a shallow clone cannot tell: both stay unless
  `--allow-older`.

## Releases and rollback

`apply` changes the environment's project. With releases, customers keep being
served a fixed version until you release the next one:

```bash
cgy apply   --env prod --yes    # the project now has the commit (endpoints may still serve the last release)
cgy release --env prod --yes    # snapshot it and switch the endpoints to the snapshot
cgy rollback --env prod --yes   # something wrong: endpoints back to the previous release
```

- A release is a snapshot named after the deployed commit
  (`cgy prod 1a2b3c4 20261129-1205`). The endpoint URLs stay the same.
- `release` refuses when the environment changed since the deploy, so the
  snapshot is always the commit it is named after.
- `rollback` only switches the endpoints; `--to <commit>` picks a release.
- Old release snapshots are deleted (`release.keep`, default 3); snapshots
  an endpoint serves and snapshots made in Cognigy are never deleted.
- **Endpoints of a protected environment are not deleted by accident.** When
  an endpoint's folder is missing from the files, `apply` stops before any
  change (exit 1) and names the endpoint; `--delete-endpoints` deletes it. An
  endpoint that is created again gets a new URL.
- `environments.<env>.release.endpoints` in `cognigy.yaml` limits which
  endpoints a release switches (default: all).
- Endpoints serving a release use their own project's connections, not the
  snapshot's: credentials stay with the environment.
- **Until an environment's first release, its endpoints serve the project
  itself**, so the first `apply` reaches customers at once. Release once
  before customers use the endpoints.
- **A rollback takes back what is in the snapshot**, such as agents, skills,
  tools and Flows. It does not take back knowledge stores or endpoint
  settings (snapshots contain neither) or connection credentials (endpoints
  use the project's own). To take those back, apply the earlier commit.

### Candidate endpoints: a final test before customers see it

Give production a second endpoint for testing (for example `Webchat Test`) and
name it as the candidate:

```yaml
environments:
  prod:
    release:
      endpoints: [Webchat]        # what customers use (default: all but the candidates)
      candidate: [Webchat Test]   # gets a release first
```

```bash
cgy release --env prod --yes                         # only 'Webchat Test' switches
# test against the Webchat Test endpoint
cgy release --env prod --promote --commit 1a2b3c4 --yes   # now 'Webchat' too
```

- `--commit` makes sure a pipeline promotes the commit it tested: it refuses
  when someone staged another one in the meantime.
- A candidate replaced before it was promoted is deleted, so `rollback`
  always goes back to a release customers had. `rollback` moves the customer
  endpoints only.
- `cgy status` shows what the customer endpoints and the candidate serve.
- `cgy test --env prod --candidate` runs the Simulator scenarios against the
  candidate's release instead of the project.

### Ship the release you tested in staging

```bash
cgy release --env prod --from staging --yes   # copy staging's release into prod and switch to it
```

- The release is the one staging's customer endpoints serve, copied into
  prod's project (it keeps its name, `cgy staging 1a2b3c4 …`). With a
  candidate in prod it goes there first; promote and rollback work as usual.
- prod must have the connections the release uses (apply the commit to prod
  first); otherwise `release` refuses, because the endpoints would keep
  staging's credentials. It warns when `overrides` differ between the two
  environments: the release has staging's values.
- Knowledge stores must have the same `referenceId` in both, because a
  snapshot does not contain them and its agents find stores by `referenceId`.
  Stores copied with `cgy knowledge copy` keep it; stores created in each
  environment (by hand, or from git) do not, and `release --from` refuses. Release
  prod's own project then: `cgy apply --env prod` and `cgy release --env prod`.

## Tests

Simulator scenarios live in `tests/scenarios/<name>.yaml`; `cgy test --env
staging` runs them against the environment's agent and fails the pipeline
(exit 5) when one does not pass:

```yaml
$kind: scenario
name: Greeting
agent: support                 # folder or name; default: the only agent
persona:
  name: Sam
  description: A polite customer who writes short messages.
mission: Say hello and ask what the assistant can help with.
maxTurns: 4                    # default 6
runs: 3                        # simulated conversations per test (default 2)
pass: 0.66                     # share of runs that must succeed (default 1)
criteria:                      # judged by an LLM
  - name: Offers help
    text: The agent greets the customer and offers to help.
```

```
✔ Greeting: 3/3 runs succeeded, 2 needed
✖ Refunds: 1/3 runs succeeded, 3 needed
    run 2, Explains the policy: The agent did not mention the 30-day limit.
```

- `--junit results.xml` writes the results for your CI system;
  `--scenario <name>` runs one.
- The Simulator does not run tool calls for agents yet, so
  scenarios that depend on tools fail for now.

## CI/CD example

`cgy init --ci github` (or `--ci gitlab`) writes a pipeline that runs the
whole lifecycle:

- **Pull request:** `validate` and `plan --env staging`, posted as a comment.
  The plan job gets only staging's API key, and refuses to run when the
  branch changes staging's `baseUrl`, `apiKey` or `projectRef` (`--trusted-ref`).
- **Merge to main:** `apply`, `test` and `release` in staging.
- **Approval 1:** `apply` in prod, `release` to prod's candidate endpoints,
  `test --candidate`.
- **Approval 2:** `release --promote`: customers get it.
- **By hand:** `rollback`.

```bash
cgy init --ci github      # .github/workflows/cognigy-{plan,deploy,rollback}.yml
```

Setting up the environments, secrets and approvals:
[docs/guide/pipelines.md](docs/guide/pipelines.md).

## Output and exit codes

Every command prints readable text by default. With `--json` it prints
exactly one JSON document on stdout when it ends, for scripts and pipelines:

- **A result:** the command's fields, plus `warnings` (a list of strings,
  empty when there are none).
- **An error:** `{ "error": { "code", "message", "hint", "details" }, "result", "warnings" }`.
  `result` is there when the command got that far: for example, the part of
  an `apply` that was done before it failed (imports, Code nodes, knowledge
  sources, each counted as it is done), an apply that did not converge, or
  the steps of a `knowledge copy` that went through (`done.targetDeleted`,
  `done.imported`).
- `cgy --json --version` prints `{ "version": "…" }`. Help (`--help`,
  `cgy help`) is text, also with `--json`.

In text mode, results go to stdout (the plan `cgy apply` shows too, so
`cgy apply --yes > deploy.log` keeps it); progress messages and errors go to
stderr. Warnings go to stderr in both modes, so a CI log shows them.

On a terminal, `Warning:`, `Error:`, the ✔ ⚠ ✖ marks and the plan's `+ ~ -`
are coloured, commit ids and `cgy/…` tags are yellow, and Cognigy ids are
dimmed. Each stream is coloured only when it is a terminal, so
`cgy plan 2> err.log` writes plain text. Colours follow `NO_COLOR` and
`FORCE_COLOR`. The JSON document never has colour codes. Field names may
still change before 1.0.

| Code | Meaning |
| ---- | ------- |
| 0 | Success (for `plan`: no changes) |
| 1 | Error: API failure, invalid files, apply incomplete |
| 2 | Usage error, or `apply` without `--yes` |
| 3 | `apply` would undo changes made in Cognigy, or `release` would not be the deployed commit (drift); also `plan --detailed-exitcode` |
| 4 | `plan --detailed-exitcode`: changes pending |
| 5 | `cgy test`: a scenario failed |

## What is not there yet

Planned (see [SPEC.md §12](SPEC.md#12-milestones)):

- **Preview environments** per branch.

**Flow agents are not supported.** `cgy` manages agents (`agents/`, with
their brand personas, skills and tools). Flow agents (set up on the Flow
agents tab of the Flows page and run by the Flow Agent node, formerly the AI
Agent node) are not pulled, planned, applied or deleted. They stay with the
[earlier Cognigy CLI](#relationship-to-the-earlier-cognigy-cli).

Not managed in git: every resource type that is not in
[Project layout](#project-layout). `cgy pull` counts them as "Not managed
yet", for example Simulator scenarios made in Cognigy (the ones in
`tests/scenarios` are managed), and `plan` and `apply` leave them alone.
The lexicon `cgy deployed <env>` is the CLI's own deploy record and is not
counted (a lexicon of your own with that name would be taken for it).
Changes to an existing locale and to connection settings other than
credentials are made in Cognigy.

## Relationship to the earlier Cognigy CLI

The earlier [Cognigy CLI](https://github.com/Cognigy/Cognigy-CLI)
(`@cognigy/cognigy-cli`, command `cognigy`) remains available and can be
installed alongside this one. Flow agents, lexicons, localization,
translation, CSV import/export and knowledge ingestion stay there for now.

## Contributing

- Read [SPEC.md](SPEC.md) and [CLAUDE.md](CLAUDE.md) first. Behaviour changes
  update the spec, and this README, in the same pull request.
- `npm test`, `npm run lint` and `npm run type-check` must pass. Integration
  tests in `test/integration/` run against a real installation and are
  skipped without credentials.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/);
  releases are generated from them by
  [semantic-release](https://semantic-release.gitbook.io/).
- Platform behaviour that surprised you goes into
  [docs/reference/cognigy-api-notes.md](docs/reference/cognigy-api-notes.md).
- Never commit credentials.

## License

See [LICENSE](LICENSE).
