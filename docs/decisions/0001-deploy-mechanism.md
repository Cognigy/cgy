# 0001 — Deploy mechanism: packages plus API

- Status: accepted (2026-11-28)
- Date: 2026-11-28
- Milestone: M0
- Answers: SPEC.md §13, questions 1–6

## Decision

Use a **hybrid**:

- **Packages** to create and update resources. The CLI builds the package
  itself from the files in git and imports it with the `replace` strategy.
- **The REST API** for everything packages cannot do: deletes, drift checks,
  endpoints, snapshots and endpoint switching, Simulator tests, and
  project creation and deletion for preview environments.
- **The platform compiles TypeScript, not the CLI.** Package import does not
  compile today (P14); that is being fixed on the platform. Until then, after
  each import `cgy` re-saves every changed Code node (and endpoint
  transformer) through the API, which compiles on the server. Releases are
  snapshotted only after that step, so live traffic never sees the
  uncompiled state.

## How it was tested

On the trial environment, using the Cognigy plugin (which calls the same
REST APIs). REST calls that needed the API key directly were not run; see
"Not tested" below.

1. Built project **A** ("Acme Shop Support") with the current agent model:
   one agent, a brand persona, a skill with a bundled tool, two tools backed
   by tool flows with Code nodes, a pre-turn hook flow, an LLM with its
   connection, and a REST endpoint. Tested end to end in conversation.
2. Exported the agent plus endpoint as a package twice without changes
   (a1, a2), and once after two edits (a3).
3. Created an empty project **B**, imported a1, tested it, then re-imported
   a3 with `replace`.
4. Edited a package offline (as the CLI would when building from files) and
   imported it into B, also without the Code nodes' compiled code.
5. Checked timestamps after real changes, a no-op save, and a change to a
   skill's bundled tool.
6. Checked snapshots, the endpoint data model, and setting a reference ID on
   create through the API.

The spike scripts are not part of this repository; what they found is below.

## Findings

### Packages

| # | Finding | Consequence for the CLI |
|---|---------|-------------------------|
| P1 | Dependency detection is complete: exporting the agent pulled in persona, skill, both tools, all three flows, LLM and connection (11 resources). | `cgy` can export by agent and trust the closure. |
| P2 | Every export assigns **new package-local `_id`s** and file names (`<type>/<_id>`). Two exports of an unchanged project share no file names. | Never use package file names or `_id`s in git. |
| P3 | Current-model resources reference each other **only by `referenceId`** (agent → persona, skills, tools, LLM, hook flow; skill → bundled tools; tool → flow). | Clean, stable references for git. |
| P4 | Flows reference their chart, nodes, locale and each other by **package-local `_id`s** (`chartReference`, `relations[].node/next/children`, `localeReference`). Nodes do have a stable `referenceId`. | The normalizer maps package-local ids to stable keys on pull and generates fresh ids on build. Prototype: `spike/normalize.py`. |
| P5 | After normalization, two exports of the same state are **identical** (36/36 documents), and a3 differs from a1 in exactly the two edited resources. | Deterministic pulls are achievable (R4). |
| P6 | Volatile fields: `_id`, `createdAt/By`, `lastChanged`, `lastChangedAt/By`, `organisationId/Reference`, `projectId/Reference`, endpoint `URLToken` (regenerated per export), `lastRelevantChangeAt`. Server-computed: `transpiled`, `hasError`, `preview`, `transpiledTransformer`. | Strip on pull. |
| P7 | Agent text is per locale (`localizedData[]` with `localeReferenceId`). Import maps package locales to project locales. | File format needs a locale dimension (single-locale shortcut for the common case). |
| P8 | Import keeps **`referenceId`s** of every resource that has one, into an empty project. | Answers Q2: identity is preserved by packages. |
| P9 | Re-import detects conflicts **by `referenceId`**. Default strategy `re-identify` creates duplicates; `replace` updates in place (agent and tool `_id`s unchanged). | `cgy apply` always uses `replace` for matched resources. |
| P10 | `replace` on a flow recreates its nodes with **new `_id`s**; node `referenceId`s stay. | Key nodes by `referenceId`, never `_id`. |
| P11 | The **endpoint has no `referenceId`**, so it is never matched and would be imported as a duplicate. Excluding it keeps the existing endpoint and its URL. | Endpoints are not deployed by package; `cgy` manages them through the API, matched by name. |
| P12 | Import is **merge-only**: resources missing from the package are left alone. | Deletes go through the API. |
| P13 | Packages built offline are accepted: the upload does not verify `index.json` `resourcesHash`. Offline edits to agent and skill landed exactly. | Building packages from git is viable. |
| P14 | **Import does not compile Code nodes.** A package without the compiled code fails at run time (`SyntaxError`). Saving the node through the node API compiles on the server. | Until the platform compiles on import, `cgy` re-saves changed Code nodes through the API after each import (R17). |
| P15 | Connection credentials are in the package **encrypted**, not in plain text, and worked after import into another project in the same organisation. | Untested across installations; keep `${env:…}` placeholders (R7) and set credentials through the API per environment. |
| P16 | Exporting one LLM also included `vgProjectSpeechSettings`, which was not selected. | `plan` must show everything a package will change, not only what was asked for. |

### API

| # | Finding | Consequence |
|---|---------|-------------|
| A1 | Creating through the API **assigns a new `referenceId`**; a supplied `referenceId` was ignored (tested through the plugin, which may drop the field; raw REST not verified). | A pure-API deploy would need a per-environment ID map. Packages avoid that. |
| A2 | Skill names must be lowercase slugs (`refunds`). | Matches the planned `skills/<name>/` layout. |

### Change detection (Q5)

| # | Finding | Consequence |
|---|---------|-------------|
| C1 | Every resource carries `lastChangedAt` (current model) or `lastChanged` (flows, endpoints, LLMs, connections). | Usable as a cheap filter. |
| C2 | A **no-op save bumps `lastChangedAt`**. | A changed timestamp means "maybe changed": compare content. |
| C3 | Changes **do not propagate**: changing a skill's bundled tool did not touch the skill or the agent. Editing a Code node did update its flow's `lastChanged`. | Drift checks look at every resource; flows can be checked at flow level. |

### Snapshots and endpoints (Q3)

| # | Finding | Consequence |
|---|---------|-------------|
| S1 | Snapshots cover every AI Agent in the project (current model included), flows, connections, LLMs. They do **not** include endpoints or Knowledge AI. Restore deletes and recreates everything with new `_id`s. | Use snapshots as release artifacts, never restore them as a deploy mechanism. |
| S2 | Endpoints target an agent by its `referenceId` (`targetType: "agent"`), and carry `entrypoint` (the project, or a snapshot) and `overrideSnapshotConnections`. | Release = create snapshot, set `entrypoint` to it. `overrideSnapshotConnections` may let environments keep their own credentials. |
| S3 | Switching an endpoint to a snapshot was **not tested** (the plugin cannot set `entrypoint`). | Test with REST. |

### Preview environments (Q6)

| # | Finding | Consequence |
|---|---------|-------------|
| E1 | New project + package import + first working answer: **37 s** (including think time between calls). | Per-PR preview projects are practical. |
| E2 | The plugin can only create a project together with an agent, and can only rename projects and agents with `DELETE_`, not delete them. | `cgy` needs REST project create and delete, and a key with those rights. |

### Simulator (Q4)

Tested with direct REST calls:
the same scenario definition created in A and B, run against A live, B live and
B's snapshot (`runConfig.entrypoint`), two runs each.

| # | Finding | Consequence |
|---|---------|-------------|
| T1 | Scenarios can be created through `POST {api}/testing/simulations` from a plain definition (persona, mission, criteria, max turns). The same definition worked in both projects. | Scenarios can live in git as files and be created per environment. |
| T2 | A scenario **without a target** runs against a current-model agent. Setting `aiAgentReferenceId` makes it a legacy (flow) scenario that cannot run against such agents; `targetType` / `agentReferenceId` are rejected on scenarios. | Store scenarios without a target; choose the target at run time. |
| T3 | Runs need `runConfig: { targetType: "agent", agentReferenceId, entrypoint, largeLanguageModelReferenceId, localeReferenceId }`. `entrypoint` can be the project or a snapshot. | `cgy test` can test a release snapshot before switching endpoints. |
| T4 | Results are machine-readable: batch `batchMetrics.runResults` (succeeded / failed) and per run `metrics.success` plus, per criterion, `achieved` and a written `reason`. | Direct mapping to exit code 5 and JUnit test cases. |
| T5 | Two runs × three batches finished in 30–40 s each. | Fast enough for a pipeline gate. |
| T6 | ⚠️ In every simulated conversation the agent made **zero tool calls** and said it could not check the order. The identical first message sent through the REST endpoint made it call `lookup_order` and answer correctly. | Platform issue to report: Execute Tool Flow tools (at least) do not run for current-model agents in the Simulator. Until fixed, the Simulator cannot gate agents that depend on such tools. |
| T7 | The Simulator API docs differ from the API: POST bodies take `projectReference` (the project `_id`) and reject `?projectId` alongside it; the AI-judge criterion is `type: "text"` with `params: { name, text }`; run paths take the scenario's `_id`, not its `referenceId`; `runConfig.targetType` / `agentReferenceId` are undocumented. | Report to the docs team; encode the working shapes in the CLI's API layer. |

Because of T6, snapshot isolation (Q3) could not be shown through the Simulator:
all three batches failed the same way.

### Final M0 tests (REST)

Run with REST scripts and a Python package builder written for the spike.

| # | Test | Result |
|---|------|--------|
| F1 | **Full round trip from files.** Export A → pull into 35 files → build a new package with fresh ids for every resource and chart relation and no compiled code → import into a new, empty project E → re-save Code nodes → test → export E → pull → compare. | ✅ Platform accepted the built package; the agent answered order and refund questions correctly in E (tool flows, skill, bundled tool, Code nodes, persona, pre-turn hook). Pulled files identical to the originals (34/34) once two normalizer rules are added: the locale is keyed by **name**, not `referenceId` (each project has its own locale; import maps it), and project speech settings are a per-project singleton. |
| F2 | **Endpoint switched to a snapshot** (`PATCH /new/v2.0/endpoints/{id}` `entrypoint`). | ✅ The endpoint served the snapshot's state (an older, broken Code node) while the live project answered correctly; switching back restored the live answer. Endpoint URL unchanged. Release and rollback work as designed. Answers Q3. |
| F3 | **Re-save a Code node through REST** (`PATCH …/chart/nodes/{id}` with `config.code`). | ✅ The platform compiled it (`transpiled` contained the new code) and the agent answered with the new value. |
| F4 | **Deletes through REST.** | ✅ Agent, skill, tool, MCP server, flow and connection all deleted (404 afterwards). ⚠️ Deleting a project's last agent also deletes all its brand personas (documented). ⚠️ The project's default LLM cannot be deleted (the first LLM becomes the default automatically). ⚠️ A connection can be deleted while an LLM still uses it: references are not enforced. |
| F5 | **Update connection credentials** (`PATCH /new/v2.0/connections/{id}` `fields`). | ✅ 204; reading back returns masked values. The LLM test endpoint confirmed the change: the provider error went from "incorrect API key" (401) to "no credits" (429) after setting the real key. The test endpoint returns HTTP 200 with `isCredentialsValid: false` in both cases; read `providerStatusCode`. |
| F6 | **Create and delete a project through REST.** | ✅ Created in ~1.5–2.3 s, deleted (202, then 404). `locale` and `color` are required, though the schema does not mark them. |
| F7 | **`referenceId` on create** (Agents API, raw REST). | ❌ Ignored; the API generates its own. Confirms packages as the only way to keep identity. |
| F8 | **Platform version endpoint.** | Not found (`/new/` only returns a welcome text). Needs another source for the version check (SPEC.md §14). |

Consequences for the CLI:

- Pull keys locales by name and treats project speech settings as a singleton.
- Deletes run in this order: agents, skills, tools, MCP servers, flows, then
  LLMs (moving the default first), then connections — and personas only if
  they still exist after the agents are gone.
- Connection checks read `providerStatusCode`, not the HTTP status or
  `isCredentialsValid`.

## Not tested

1. Simulator with tool calls working (blocked by T6).
2. Credentials in packages across **different installations** (P15). Moot
   for the CLI, since credentials are set per environment through the API.
3. The platform version check (F8).
4. MCP servers and knowledge store configuration inside packages (M3).

## Consequences

- SPEC.md R17–R19 added; §13 answered; decisions recorded in SPEC.md §14.
- Once the platform compiles on import, the re-save step becomes a check that
  stored and running code match.
- M1 includes the normalizer and package builder; the spike's Python
  prototypes are ported to TypeScript and covered by tests.
- The REST tests above are the first tasks of M1, before the deploy engine is
  built on these findings.
