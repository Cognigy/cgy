# CLAUDE.md

Guidance for [Claude Code](https://claude.com/claude-code) when working in this
repository. This file is read automatically at the start of every session — keep
it current, and keep it short.

> This repository is **public**. Never commit credentials, customer data,
> real project or endpoint IDs, internal links, or platform security findings
> that are not disclosed: code, docs, fixtures and test data must be safe for
> anyone to read.

## What this repository is

The **NiCE Cognigy CLI** (npm `@cognigy/cgy`, command `cgy`): a git-native CLI
that pulls a NiCE Cognigy project into files and deploys it from CI/CD to
several environments with plan / apply / test / release / rollback.

**[SPEC.md](SPEC.md) is the source of truth.** Read the relevant sections
before starting any task. If an implementation needs behaviour the spec does
not describe, or contradicts it, update the spec in the same PR and call it out
in the PR description — do not silently diverge.

Status: pre-implementation. Milestones are in SPEC.md §12; open questions in
§13. Do not guess answers to open questions — ask, or leave a clearly marked
TODO and an issue.

## How to work in this repo

- **Small PRs.** One command, one resource module, or one engine feature per
  PR, with tests. Never merge your own PR.
- **Keep README.md current.** A PR that adds or changes a command, option,
  file or secret updates the README in the same PR.
- **Tests are required.** Unit tests with recorded API responses for every
  module; a round-trip test for every resource type (SPEC.md §11).
- **Conventional Commits are load-bearing.** Releases are cut automatically by
  `semantic-release` (see `.releaserc.json`). `feat:` → minor, `fix:` /
  `perf:` / `refactor:` / `docs:` / `revert:` → patch, `feat!:` or
  `BREAKING CHANGE:` → major. `chore:` / `test:` / `ci:` / `build:` → no
  release.
- **Do not hand-edit `CHANGELOG.md` or bump `package.json#version`** — both are
  owned by `semantic-release`.
- **Releases:** every merge to `main` with a `feat`/`fix`/... commit publishes
  the next version to npm (no prereleases, no release branch); see
  `docs/releasing.md`. While on 0.x a breaking change still makes semantic-
  release jump to 1.0.0: discuss before merging a `feat!` or `BREAKING CHANGE`.
- **PRs** fill out `.github/PULL_REQUEST_TEMPLATE.md` and link the issue
  (`Fixes #123`). Issue templates live in `.github/ISSUE_TEMPLATE/`.
- **Code ownership** is in `.github/CODEOWNERS`.
- **Licence** is in `LICENSE`. Do not paste in code under other licences.
- **Secrets** never get committed. `.env*` is gitignored on purpose. Test
  credentials come from environment variables; tests skip when they are absent.

## Commands worth knowing

```bash
npm ci              # install from lockfile (CI-style)
npm run lint        # ESLint (also forbids process.exit and console in src/)
npm run type-check  # tsc --noEmit over src/ and test/
npm test            # compiles src/ + test/ to dist-test/, runs node:test
npm run build       # compiles src/ to dist/ (what gets published)
node dist/cli.js    # run the built CLI
node --env-file=.env test/integration/status.mjs   # against a real environment (needs .env; skipped without it)
node --env-file=.env test/integration/pull.mjs     # pull twice; the second pull must change nothing
node --env-file=.env test/integration/pull-authors.mjs  # a new project: a change to every resource type is committed as the user who made it
node --env-file=.env test/integration/plan.mjs     # pull, plan (no changes), edit, plan (exactly that change), build
node --env-file=.env test/integration/apply.mjs    # CHANGES the project in CGY_IT_PROJECT_ID: apply a Code node change, check the agent, revert
node --env-file=.env test/integration/roundtrip.mjs  # creates a new project, applies the source project's files to it, round trip, deletes it
node --env-file=.env test/integration/add.mjs      # CHANGES the project in CGY_IT_PROJECT_ID: cgy add skill/persona/agent, apply, remove again
node --env-file=.env test/integration/knowledge.mjs  # two new projects: agents use knowledge stores by name across environments
node --env-file=.env test/integration/knowledge-git.mjs  # a new project: stores as CTXT files, pull, edit, apply, pull again
node --env-file=.env test/integration/knowledge-copy.mjs  # two new projects: cgy knowledge copy, every case
node --env-file=.env test/integration/release.mjs  # a new project: release, rollback, with real answers from the endpoint
node --env-file=.env test/integration/release-candidate.mjs  # a new project: candidate endpoint, promote, rollback, with real answers
node --env-file=.env test/integration/test.mjs     # a new project: cgy test with a passing and a failing scenario
node --env-file=.env test/integration/sample.mjs   # two new projects: examples/acme-support through the pipeline's commands
node --env-file=.env test/integration/release-from.mjs  # two new projects: release --from staging, test --candidate, promote
node --env-file=.env test/integration/deploy-record.mjs  # a new project: the deployed commit is recorded in the environment and read without the tag
```

The scripts need `CGY_SPIKE_BASE_URL` and `CGY_SPIKE_API_KEY`, and some need
`CGY_IT_PROJECT_ID` (a project they read or change) or `CGY_IT_SOURCE_PROJECT_ID`
(a project they copy from and only read); without them they are skipped. Use
a test project for `CGY_IT_PROJECT_ID`, never one you test by hand: scripts
that change an environment use it or a project they create and delete
themselves.

CI (`.github/workflows/ci.yml`) runs all of these on Node 24 and the current
LTS for every pull request.

Tests use Node's built-in runner (`node:test`, `node:assert/strict`). Run a
command in-process with `runCli()` from `test/helpers.ts`; it captures stdout,
stderr and the exit code.

## Project structure

Layout (SPEC.md §10). `src/cli.ts` is the entry point and the only place that
sets the exit code; `src/main.ts` builds the program; `src/errors.ts` has the
typed errors and exit codes; `src/output.ts` writes text or JSON. Commands are
`CommandRegistrar`s listed in `src/commands/index.ts`.

```
src/commands/        CLI commands: parsing, output mode, exit codes only
src/engine/          desired vs actual state, plan, apply, drift
src/resources/<type> one module per resource type (ResourceModule interface)
src/api/             the only place that makes HTTP calls
src/project/         cognigy.yaml, overrides, placeholders, git operations
src/output/          text / JSON / Markdown renderers
schemas/             JSON Schemas for resource files
test/                unit, round-trip and CLI tests
```


## Conventions and gotchas

- TypeScript, Node.js 24, ESM.
- Library code never calls `process.exit` and never writes to stdout; it throws
  typed errors and returns results. Only `src/commands` maps errors to exit
  codes (SPEC.md §7).
- All HTTP goes through `src/api/` (`ApiClient`): auth by `X-API-Key`, retries
  with backoff, `ApiError` for failures. Never put the key in messages.
- For resource operations use the typed client `api.cognigy`
  (`@cognigy/rest-api-client`, see ADR 0002), e.g.
  `api.cognigy.readProject({ projectId })`. It sends through our adapter, so
  the rules above still apply. Import it by name:
  `import { RestAPIClient } from '@cognigy/rest-api-client'`.
- `api.get/post/patch/delete('core' | 'agents' | 'testing', path)` remain for
  the rare call the client does not cover.
- Pull pipeline: `api/packages.ts` (export, download, unzip) → `project/normalize.ts`
  (stable keys, no volatile fields) → `project/files.ts` (layout, Markdown,
  code, placeholders) → `project/writer.ts`. The reverse for deploys:
  `project/loader.ts` (files → documents) → `project/build.ts` (fresh ids,
  package). `project/plan.ts` compares files with the environment rendered
  as files. Fixtures: `test/fixtures/package.ts` mirrors a real export,
  `test/fixtures/fake-cognigy.ts` is a stateful fake API (export, upload,
  merge, deletes, node saves, credentials) for command tests.
- `apply`: `project/state.ts` (desired vs actual) → `project/plan.ts` →
  `project/apply.ts` (pure decisions) → `commands/apply.ts` (import, compile,
  credentials, deletes, tag, verify).
- Resource files mark their type with `$kind` (never `kind`, which some
  platform resources use themselves).
- Never write internal IDs, timestamps or resolved secrets into resource files.
  Output must be deterministic: pulling twice gives no diff.
- Every command must work non-interactively and support `--json`.
- Applies run sequentially in dependency order; stop on first failure and
  report what was applied.
- Keep dependencies light (SPEC.md R12). Ask before adding a large dependency.
- **Log Cognigy API oddities** in `docs/reference/cognigy-api-notes.md`
  (behaviour that is surprising, undocumented or differs from the docs, and
  what the CLI does about it) in the PR that runs into them.

## Resources

- Specification: [SPEC.md](SPEC.md)
- Decisions: `docs/decisions/` (0001 deploy mechanism, 0002 REST client)
- Cognigy API oddities: `docs/reference/cognigy-api-notes.md`
- NiCE Cognigy documentation: https://docs.cognigy.com
- Semantic-release: https://semantic-release.gitbook.io/
- Conventional Commits: https://www.conventionalcommits.org/
- Claude Code docs: https://docs.claude.com/claude-code
