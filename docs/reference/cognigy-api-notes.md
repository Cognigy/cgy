# Cognigy API notes

Behaviour of the NiCE Cognigy platform and its APIs that is surprising,
undocumented or differs from the documentation, and how `cgy` deals with it.
Add an entry whenever you find one (newest at the end of its section); link
the evidence (an ADR finding, a test, a PR).

Each entry: **what happens**, then *what the CLI does about it*.

## Identity

- **Endpoints have no `referenceId`.** Every other resource does. A package
  import cannot match an endpoint to an existing one, so it imports a
  duplicate with a new URL. *Endpoints are never put in packages; `cgy`
  matches them by name and manages them through the REST API.*
  (ADR 0001 P11)
- **Creating a resource through the REST API ignores a supplied
  `referenceId`** and generates a new one. *Resources that already have an
  identity in git are created by package import, which keeps `referenceId`s.*
  (ADR 0001 A1, F7)
- **Package import keeps `referenceId`s, but every export assigns new
  package-local `_id`s and file names.** Two exports of an unchanged project
  share no file names. *Nothing package-local is written to git.* (P2, P8)
- **Flow internals refer to each other by package-local `_id`**
  (`chartReference`, chart `relations`, `localeReference`), while nodes have a
  stable `referenceId`. A `replace` import recreates a flow's nodes with new
  `_id`s. *Pull maps them to stable keys; build assigns fresh ids.* (P4, P10)
- **Each project has its own locale `referenceId`.** The same locale (`en-US`)
  differs between projects; import maps package locales to project locales.
  *Locales are keyed by name.* (F1)
- **Agents reference their locale by `localeReferenceId`, flows by
  `localeReference`** (a package-local `_id`). *Both are rewritten on pull.*
- **Exports carry `lastChangedBy` (a user `_id`) and `lastChanged` (Unix
  seconds) per resource, but only the last editor.** Who changed a resource
  before them is only in the audit events (`GET /v2.0/auditevents`, which
  ignored a `projectId` filter when tried). The platform's own changes show
  as `000000000000000000000000`. *`cgy pull` commits each changed file as the
  resource's last editor (pull.authors); platform changes as whoever runs
  cgy.*
- **Flow parts record no editor:** charts, nodes and flow settings have no
  `lastChangedBy` (nor do project speech settings), but changing a node or a
  flow's settings sets the flow's `lastChanged`/`lastChangedBy`. *Pull
  attributes flow parts to their flow's editor; speech settings to no one.*
  Tested live for every type the REST API can change (pull-authors).
- **`PATCH /connections/{id}` accepts only `fields`** (credentials), not
  `name`. `POST /v1/mcp-servers` needs `projectId` in the body as well as the
  query (403 "unable to verify project authorization" otherwise).
- **`GET /v2.0/users/{id}` returns the email in `id`, not `email`;** the
  user's database id is `_id`. An organisation admin's API key can read every
  user. *Where the key may not read users, `cgy pull` warns once and
  names users `Cognigy user <id>`.* (pull-authors)
- **A resource with the same `referenceId` in a different folder is the same
  resource.** Renaming a resource (folder and name) in the files must not
  delete it. *`plan` reports renames; `apply` replaces in place.* (PR #25, #27)

## Packages and import

- **The default conflict strategy `re-identify` imports a renamed copy and
  relinks references to it.** *`apply` always uses `replace` for resources
  that exist.* (P9)
- **Import is merge-only:** resources missing from a package are kept.
  *Deletes go through the REST API.* (P12)
- **The upload does not check `index.json` `resourcesHash`.** Packages built
  offline are accepted. *This is what makes `cgy build` possible.* (P13)
- **Import does not compile Code nodes.** Without the compiled code the
  runtime fails on the TypeScript. *`apply` never sends compiled code and
  re-saves every Code node of an imported flow through the node API, which
  compiles it.* (P14, R17)
- **The import maps every package locale onto a project locale.** A locale
  the project lacks can only be mapped onto another one, and its texts (Flow
  node localizations) then land in that locale. *`apply` creates missing
  locales first (`POST /locales` with `projectId`, `name`, `nluLanguage`),
  so each maps onto its namesake.*
- **Saving a Code node whose code does not compile succeeds.** The node API
  answers 2xx and only sets `config.hasError: true` on the node. *`apply`
  reads each node again after the save and stops with `apply.code_error`
  when it is marked.*
- **Connection credentials in a package are encrypted with the exporting
  installation's key, and import decrypts every field.** A plain value fails
  the whole import with `Invalid initialization vector`. *Built packages carry
  connections with empty `fields`; credentials are set through the API.*
  (P15, PR #26)
- **Importing an LLM checks that its connection works** (`LLM Gateway request
  failed with status 400: credentials.apiKey.apiKey should not be empty`). A
  new connection and its LLM cannot be imported in one package. *`apply`
  imports new connections first, sets their credentials, then imports the
  rest.* (PR #26)
- **Exporting one LLM also includes `vgProjectSpeechSettings`**, which was not
  selected. *`plan` shows everything an import changes.* (P16)
- **Export volatile fields:** `_id`, `createdAt/By`, `lastChanged(At/By)`,
  `organisationId/Reference`, `projectId/Reference`, endpoint `URLToken`
  (regenerated per export), `lastRelevantChangeAt`; server-computed:
  `transpiled`, `hasError`, `preview`, `transpiledTransformer`. *Stripped on
  pull.* (P6)

## Resources

- **A persona can be gone before its own delete.** Deleting all seven agents
  of a project and then their shared persona, the persona's `DELETE` answered
  404 "agent persona not found": it had been removed along the way. *`apply`
  counts a 404 on a delete as deleted.*
- **The platform drops empty lists on some fields and keeps them on others:**
  an agent's empty `skillReferenceIds` and a skill's empty `bundledTools` are
  removed, an agent's empty `toolReferenceIds` is kept. *`plan` treats an
  empty list, no value and a missing key as the same; `cgy add` templates
  match what the platform stores.* (PR #25, #26)
- **Skill names must be lowercase slugs** (`refunds`, `order-tracking`). Tool
  names are what the LLM calls (`lookup_order`). *`cgy add` normalizes both.*
  (A2)
- **A persona's `voiceConfig` cannot be empty;** empty strings are rejected.
  *`cgy add persona` copies a working voice configuration.*
- **Deleting a project's last agent also deletes all its brand personas.**
  *Personas are deleted last, only if they still exist.* (F4)
- **The project's default LLM cannot be deleted;** the first LLM becomes the
  default automatically. *`apply` reports it with a hint.* (F4)
- **References are not enforced:** a connection can be deleted while an LLM
  uses it. *`validate` and `apply` check references in the files.* (F4)
- **An agent has at most one pre-turn hook.** *`cgy add flow --agent`
  refuses a second one.*
- **An MCP server cannot be deleted while tools imported from it exist.**
  Remove the tools first.
- **MCP servers with `oAuth2` or `customHeader` auth need a connection that
  exists in the project** (`authConnectionReferenceId`); empty `headers` are
  not stored; `timeoutSeconds` defaults to 12; names need not be unique.
  *`cgy add mcp-server` writes exactly that.*
- **Chart relations come back sorted by node**, whatever order they were
  imported in. *Pull and the `cgy add flow` template sort them the same way.*
  (PR #28)

- **Knowledge chunks are exported with their embedding vector.** Packages
  carry `knowledgeStore`, `knowledgeSource` and `knowledgeChunk`, each chunk
  with `embedding.vector` (1536 numbers for `text-embedding-3-small`). Reading
  chunks through the REST API returns no vector. (spike K2–K4)
- **Imported chunks without a vector are not embedded, and the store gets no
  vector index** (`500 Vector DB index not found` on every later chunk save
  or create; the store cannot be repaired). A store gets its index on import
  only when its chunks carry vectors, which the import trusts as they are.
  *To deploy chunk text from git, the target computes the vectors in a
  temporary store first.* (K4, K11, K12, K14)
- **A package `replace` of a knowledge store replaces its whole content:**
  sources and chunks not in the package are deleted, including sources
  ingested in the target. *Existing stores are changed through the API, never
  replaced.* (D3)
- **Creating a URL source returns a task, not the source** (`taskData`,
  `ingestKnowledgeSource`); the source is `ingesting` until `ready`. An
  exported URL source does not contain its `url`. (D2, D5)
- **A CTXT upload (`POST …/sources/upload`) must be sent as
  `application/octet-stream`:** with `text/plain` the platform receives an
  empty file and fails with `Invalid 'ctxt' source file is received`. The
  source is named after the file. Chunk metadata comes back as strings, and
  the order of its keys varies. (C1–C4)
- **Stores cannot be created through the API with a given `referenceId`**
  (`400 Field 'referenceId' is not allowed`). (K13)
- **Generative AI settings are not in packages,** although the LLMs they refer
  to are. They are project settings, set with `PATCH /projects/{id}/settings`.
  (K5)
- **A knowledge store needs the project's Knowledge Search model first**
  (`500 Generative AI Provider not configured for the project`), and that
  model must be an embedding model (`400 … modeltype is not allowed for the
  use case knowledgeSearch` for a chat model). (K6, K7)

## REST API

- **`POST /new/v2.0/projects` requires `locale` and `color`,** though the
  schema does not mark them as required. (F6)
- **Connection credentials:** `PATCH /new/v2.0/connections/{id}` with `fields`
  returns 204; reading back returns masked values. (F5)
- **The LLM test endpoint returns HTTP 200 with `isCredentialsValid: false`**
  for both a wrong key and a valid key without credits. *Read
  `providerStatusCode` (401 vs 429).* (F5)
- **There is no platform version endpoint** (`/new/` returns a welcome text).
  The package's `index.json` carries `cognigyVersion`. (F8)
- **Timestamps are not reliable change markers:** a no-op save bumps
  `lastChangedAt`, and changes do not propagate to parents (changing a skill's
  bundled tool does not touch the skill or the agent; editing a Code node does
  update its flow). *Drift compares content.* (C1–C3)
- **Project settings: GET returns Generative AI use cases that PATCH
  refuses** (`Field 'flowGeneration' is not allowed`): `intentSentenceGeneration`,
  `flowGeneration`, `generateNodeOutput`, `lexiconGeneration`, `voiceToVoice`,
  `askAi` (the REST client's `TConfigurableGenerativeAIUseCases` leaves them
  out). *`project/settings.yaml` leaves them out too.* A new project returns
  no Generative AI settings at all.
- **Some core routes exist under both `/new/v2.0` and `/v2.0`.** *`cgy` uses
  `/new/v2.0`.*
- **Creating a knowledge source returns it wrapped** in `{ knowledgeSource }`;
  creating a chunk requires `order`. (K8)
- **Creating a project fails now and then** with `500 Unable to create
  locale`; a retry works. (K9)

## Snapshots and endpoints

- **Snapshots do not include endpoints or Knowledge AI.** Restore deletes and
  recreates everything with new `_id`s. *Snapshots are release artifacts,
  never a deploy mechanism.* (S1)
- **An endpoint can serve a snapshot:** `PATCH /new/v2.0/endpoints/{id}` with
  `entrypoint` set to the snapshot id; the URL stays the same. *Release and
  rollback switch `entrypoint`.* (S2, F2)
- **`overrideSnapshotConnections` works as documented:** an endpoint serving
  a snapshot uses the connections of its own project (matched by
  `referenceId`) instead of the snapshot's. Tested with a snapshot whose LLM
  key was broken: off, the endpoint failed ("Agent turn failed"); on, it
  answered with the project's key. Per the docs a connection that exists only
  in the snapshot is not replaced. *`release` switches it on for every
  endpoint it points at a snapshot, and it is not kept in endpoint files.*
- **An endpoint's `flowId` must be the flow's `referenceId`;** a database
  `_id` is rejected with `should be of format 'uuid'`. `agentId` is also a
  `referenceId`. *Both are kept as they are: they are the same in every
  project.* (PR #31)
- **An endpoint's `localeId` is the project's locale `referenceId`**, which
  differs per project (see Identity). *Stored as `locale:<name>` and mapped
  back on apply.* (PR #31)
- **`PATCH /endpoints/{id}` replaces `settings` as a whole.** Leaving out a
  secret clears it. *`apply` fills secrets whose variable is not set from the
  current endpoint.* (PR #31)
- **Endpoints created on newer platform versions store more transformer
  switches** (`injectTransformerEnabled`, `notifyTransformerEnabled`), all
  `false`. *Switches that are off are left out on pull and in `plan`; apply
  sends the three every version knows.* (PR #31)
- **The endpoint list returns only a summary.** *Each endpoint is read
  separately.* (PR #31)

- **Snapshot names allow only letters, digits, spaces, `-`, `_` and `.`**
  (`Field 'properties.name' should be of format 'resource-name'`; `/` and `:`
  are refused). *Release names are `cgy <env> <commit7> <yyyymmdd-hhmm>`.*
- **The snapshot task does not return the snapshot's id.** *`cgy` finds it by
  its (unique) name.*
- **Projects allow few snapshots** (4 on the trial installation): the next
  task fails with `Limit of allowed Snapshots for this project has been
  exceeded`. *`release` deletes the oldest unused release snapshot first.*
- **Deleting a snapshot that an endpoint serves is accepted** (a
  `deleteSnapshot` task). *`cgy` never deletes a snapshot an endpoint uses.*
- **An endpoint serves a fresh snapshot right away;** packaging it
  (`/snapshots/{id}/package`) is not needed. (release integration test)
- **A snapshot can be moved to another project:** `POST /snapshots/{id}/package`
  (task), `POST /snapshots/{id}/downloadlink`, download (the link needs the
  API key: without it 401; the file is an encrypted `csnap` archive),
  `POST /new/v2.0/snapshots/upload` multipart `projectId` + `file` (task).
  *`release --from` uses it.*
- **An uploaded snapshot keeps its name and description;** `name` and
  `description` fields in the upload are ignored, there is no route to rename
  a snapshot, and the same snapshot can be uploaded twice (two snapshots of
  the same name). The upload task does not return the new id. *`cgy` finds it
  as the snapshot that was not there before, and counts releases copied from
  other environments (`env=<other>` in the description) as this one's.*
- **`GET /snapshots/{id}/resources` answers 400 `Missing field
  'selectedResourceType'`** even when it is sent (in the query, as the REST
  client does). *`release --from` reads the release's connections from the
  files of its commit instead.*
- **Override Snapshot Connections across projects:** a snapshot moved from
  staging to prod, with staging's LLM key broken: `overrideSnapshotConnections:
  false` fails, `true` answers with prod's key (matched by `referenceId`).
  *`release --from` refuses when prod lacks one of the release's connections.*
- **A snapshot moved to another project keeps its agents' knowledge store
  `referenceId`s,** and snapshots contain no stores (S1): in the target, the
  agent finds no store unless one there has the same `referenceId`. Seen live:
  the sample's FAQ store, created per environment, answered in staging and not
  from the moved release in prod. *`release --from` refuses when the
  referenceIds differ.*
- **The Simulator runs a snapshot:** `runConfig.entrypoint` set to a snapshot
  id runs that version, not the project (release-from integration test).
  *`test --candidate`.*
- **Setting a connection's credential variables replaces its key on apply**
  (rotation, by design): an integration test that set them to dummy values
  broke the copied connection. *Tests leave them unset for existing
  connections.*

## Knowledge stores in git

- **Uploaded CTXT must be `application/octet-stream`** (spike C1); the source
  is named after the file and renamed afterwards with `PATCH
  …/sources/{id}` (C2). *`apply` uploads, polls the source list until the new
  source is `ready`, then renames it.*
- **The upload response is a task, not the source.** *The new source is found
  as the one that was not there before the upload.*
- **A source's chunks cannot be replaced as a whole.** *A changed source is
  deleted and uploaded again; the platform chunks and embeds it.*
- **Stores created through the API get a new `referenceId`** (K13). *Managed
  stores are matched by name, and agents that use a new store are imported
  after it exists.*
- The full round trip was checked live (`test/integration/knowledge-git.mjs`):
  pull, apply, verification and a second pull show no change.

## Simulator (`/testing`)

- **The API differs from its documentation:** POST bodies take
  `projectReference` (the project `_id`) and reject `?projectId` alongside it;
  the AI-judge criterion is `type: "text"` with `params: { name, text }`; run
  paths take the scenario's `_id`, not its `referenceId`;
  `runConfig.targetType` / `agentReferenceId` are undocumented. (T7)
- **A scenario with `aiAgentReferenceId` becomes a legacy (flow) scenario**
  that cannot run against current-model agents. *Scenarios are stored without
  a target; the target is chosen at run time.* (T2)
- **Scenario names must not contain `\ / : * ? " < > | ¥`.** *`cgy test`
  names them `cgy <name> (<hash>)`.*
- **Lists are `{ data, pagination }`; batch status goes `IN_PROGRESS` →
  `COMPLETED`;** each run in a batch's run list already carries
  `metrics.success` and `metrics.results[]` (`criterion.params.name`,
  `achieved`, `reason`). Deleting a scenario: `DELETE
  /testing/simulations/{id}?projectId=`. (cgy test)
- ⚠️ **Current-model agents make no tool calls in the Simulator,** while the
  same message through a REST endpoint does. Reported; blocks `cgy test` for
  tool-using agents. (T6)

## Deploy record (`/lexicons`)

- **A project has no free-text field** (`name`, `color`, locale and handover
  settings only), and a snapshot per deploy would use up the snapshot limit.
  *The commit last applied is kept in a lexicon named `cgy deployed <env>`:
  `GET /lexicons?projectId=` lists `name` and `description`, `POST /lexicons`
  takes `{ projectId, name, description }`, `PATCH /lexicons/{id}` changes the
  description. A lexicon without entries that no Flow uses does nothing.
  Through the typed client: `indexLexicons`, `createLexicon`,
  `updateLexicon`.*
- ⚠️ **`PATCH /lexicons/{id}` with only `description` fails with 500**
  ("Internal Server Error"); with `name` and `description` it works (204).
  Seen on api-trial, 2026-12-10. *`cgy apply` always sends the name along.*
- Checked against a live environment (api-trial, 2026-12-10, by
  `test/integration/deploy-record.mjs`): the name may contain spaces, the
  record's description (about 130 characters) is stored and listed whole,
  and the project graph's lexicon entries keep the record out of "Not managed
  yet".
