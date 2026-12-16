# Getting started: your Cognigy project in git, deployed by a pipeline

This guide takes you from a project built in Cognigy to a pipeline that
deploys it to staging and production. Allow about an hour. You need:

- A Cognigy installation with AI Agents, and an API key for each environment
  (in Cognigy: *My Profile → API Keys*).
- Node.js 24 or later, and git.
- A GitHub or GitLab repository.

No project yet? Start from the [Acme sample](../../examples/acme-support/).

## 1. Install cgy

```bash
npm install --global @cognigy/cgy
cgy --version
```

## 2. Put the project into git

Use the project you build in (dev):

```bash
mkdir support-agent && cd support-agent && git init
cgy init --base-url https://api-trial.cognigy.ai --project-ref "Support"
export CGY_DEV_API_KEY=...        # never in a file in git
cgy status --env dev              # checks the connection
cgy pull --env dev                # the project as files
git add . && git commit -m "Support agent from Cognigy"
```

`cgy init` also writes a skill for AI coding clients (`.claude/skills/cgy/`
and `.agents/skills/cgy/`): open the directory in Claude Code, Codex, GitHub
Copilot, Cursor or Gemini CLI and the client knows how to work with `cgy`
and which rules to keep. See
[AI coding clients](../../README.md#ai-coding-clients).

Connection credentials are `${env:…}` placeholders in the files, for example
`CGY_CONNECTION_OPENAI_APIKEY`: they never go into git. `cgy validate --env
dev` lists the variables an environment needs that are not set.

Knowledge you write yourself (FAQs, policies) can be managed in git too: list
the stores in `cognigy.yaml` under `knowledge.stores` and pull again. See
[Knowledge](../../README.md#knowledge).

## 3. Add staging and production

Create a project for each in Cognigy (empty is fine: the first apply fills
it), and add them to `cognigy.yaml`:

```yaml
environments:
  dev:
    baseUrl: https://api-trial.cognigy.ai
    projectRef: Support
    apiKey: ${env:CGY_DEV_API_KEY}
  staging:
    baseUrl: https://api-staging.example.com
    projectRef: Support
    apiKey: ${env:CGY_STAGING_API_KEY}
  prod:
    baseUrl: https://api.example.com
    projectRef: Support
    apiKey: ${env:CGY_PROD_API_KEY}
    protected: true
    release:
      candidate: [Support Test]   # a second endpoint, for the final test
```

The candidate endpoint is an endpoint like the customers' one, under another
name; add it as a folder in `endpoints/` (copy the existing one and change
`name`). Values that differ per environment (a URL, a model) go under
`overrides` in `cognigy.yaml`.

Try a deploy by hand once:

```bash
export CGY_STAGING_API_KEY=...
cgy plan --env staging
cgy apply --env staging --yes
```

## 4. Add tests

Scenarios in `tests/scenarios/` are conversations the Simulator has with
your agent; a scenario fails when the criteria are not met, and so does the
pipeline:

```yaml
$kind: scenario
name: Order status
persona:
  name: Sam
  description: A customer who writes short messages.
mission: Ask where order ACME-10001 is.
criteria:
  - name: Gives the status
    text: The assistant says the order has shipped and when it arrives.
```

```bash
cgy test --env staging
```

## 5. Add the pipeline

```bash
cgy init --ci github      # or: cgy init --ci gitlab
git add . && git commit -m "Cognigy pipeline" && git push
```

Then set up the environments and secrets as
[the pipeline guide](pipelines.md) describes. From now on:

- **A pull request** shows what it would change in staging.
- **A merge** deploys to staging, tests it and releases it there.
- **Production** takes two approvals: the first deploys the commit to
  production, releases it to the candidate endpoint and tests it there; the
  second gives it to customers.
- **Rollback** is a button (GitHub) or a manual job (GitLab).

## 6. Day to day

- **Build in the UI?** Build in dev, then `cgy pull --env dev` on a branch and
  open a pull request. Pull merges: it never overwrites the branch, and the
  commits name who changed what in Cognigy.
- **Build in files?** Edit, `cgy plan --env dev`, `cgy apply --env dev`, then
  a pull request.
- **Someone changed staging or production by hand?** The pipeline stops
  rather than overwrite it. Pull the change into git, or apply with
  `--discard-drift` to undo it.
- **`cgy status --env prod`** shows the deployed commit, the release
  customers have and the candidate's, and any drift.
