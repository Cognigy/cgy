# 0002 — Use @cognigy/rest-api-client behind our ApiClient

- Status: accepted
- Date: 2026-11-28

## Decision

Resource operations use the official `@cognigy/rest-api-client`, reached
through `ApiClient.cognigy`. The client sends every request through our own
HTTP adapter (`src/api/adapter.ts` → `ApiClient.send`), so our rules apply to
all traffic:

- `X-API-Key` set by us; the client's own auth headers are not forwarded.
- Retries: GET/HEAD/PUT/DELETE/PATCH on 429, 502–504 and network errors; POST
  only on 429. A POST is never re-sent after a 5xx or a dropped connection.
- Errors are our `ApiError` (exit code, hint, `traceId`), never containing the
  key or query strings.
- The key is only ever sent to the configured origin.

`src/api/` stays the only place that does HTTP. Swapping the client out later
touches only that folder.

## Why

Checked against version 2026.24.0:

| Question | Finding |
|---|---|
| Coverage | All three APIs we use: core (packages create/upload/merge, snapshots, endpoints, chart nodes, connections, projects), Agents API (agents, personas, skills, tools, MCP servers, built-ins) and Simulator (scenarios, runs, batches). Typed. |
| Maintenance | Released with the platform (2026.24.0 on 2026-11-24); fits "current release line only" (SPEC.md §14). |
| ESM on Node 24 | Works with a **named** import (`import { RestAPIClient }`); the default import is the CommonJS `module.exports` object. |
| API-key auth | Supported; we set the header ourselves instead. |
| Its own retries | 5xx retried only for GET/HEAD/OPTIONS/PUT/DELETE — but network errors for every method, POST included, and no retry of PATCH or of POST on 429. Replaced by our adapter. |
| Errors | Typed classes with `traceId` and `detail`. Replaced by our `ApiError` through the adapter. |
| URLs | Core at `/v2.0/…` (not `/new/v2.0/…`), Agents API at `/v1/…`, Simulator at `/testing/…`, all relative to the host. Verified live: `/v2.0` and `/new/v2.0` both answer. |
| Uploads | Package upload sends multipart form data through the adapter (handled). Resumable `tus` uploads bypass the adapter and read the key from `setCredentials`, so the client also gets the key for that path only. |

## Costs

- Runtime dependencies grow from 2 to 77 packages (~26 MB installed),
  including `axios`, `ajv` and `tus-js-client`. More upgrade and security churn,
  as seen in the earlier CLI.
- About 40 ms added to start-up (total ~0.17 s). Can be lazy-loaded if needed.
- Proprietary licence (Cognigy); fine for a Cognigy package.

## Alternatives considered

- **Own `fetch` client only** — lightest, but every endpoint and the upload
  formats would be ours to maintain, including the Agents API while in beta.
- **Types only** (dev dependency) — types without the runtime weight, but the
  calls and uploads would still be ours.
