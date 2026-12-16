import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unpack, type PackageFiles } from '../../src/api/packages.js';
import { buildPackage } from '../../src/project/build.js';
import { normalizePackage, type NormalizedDoc } from '../../src/project/normalize.js';
import { sampleSettings, zipPackage } from './package.js';
import { parseCtxt } from '../../src/project/ctxt.js';

export const PROJECT_ID = '5f8e3c2a1b4d6e7f8a9b0c1d';
export const KEY = 'test-key-123';

const TOP_LEVEL = new Set(['aiAgentV2', 'aiAgentV2Persona', 'aiAgentV2Skill', 'aiAgentV2Tool', 'aiAgentV2McpServer', 'largeLanguageModel', 'connection', 'flow', 'locale']);
const DELETE_ROUTES: Record<string, string> = {
  '/v1/agents/': 'aiAgentV2',
  '/v1/skills/': 'aiAgentV2Skill',
  '/v1/tools/': 'aiAgentV2Tool',
  '/v1/mcp-servers/': 'aiAgentV2McpServer',
  '/v1/agentpersonas/': 'aiAgentV2Persona',
  '/v2.0/flows/': 'flow',
  '/v2.0/largelanguagemodels/': 'largeLanguageModel',
  '/v2.0/connections/': 'connection',
};

/** A stable fake database id for a stable key. */
export function dbId(key: string): string {
  return createHash('sha1').update(key).digest('hex').slice(0, 24);
}

/**
 * A fake Cognigy API for one project. The project's contents are either
 * `pkg()` (read-only tests) or `state` (documents that exports, imports,
 * deletes and node saves read and change). Every export gets fresh
 * package-local ids, like the real platform.
 */
export class FakeCognigy {
  baseUrl = '';
  requests: string[] = [];
  deletedPackages = 0;
  /** Read-only contents. Ignored when `state` is set. */
  pkg: () => PackageFiles = () => ({});
  /** Mutable contents, as documents. */
  state?: NormalizedDoc[];
  merges: Array<{ resourceIds: string[]; strategies: Array<{ _id: string; identityConflictStrategy: string }>; localeMapping: unknown[] }> = [];
  compiled: string[] = [];
  credentialPatches: Array<{ id: string; fields: unknown }> = [];
  /** Endpoints as the API returns them (with _id, URLToken, entrypoint, timestamps). */
  endpoints: Array<Record<string, unknown>> = [];
  /** PATCH /projects/{id}/settings calls. */
  settingsPatches = 0;
  /** Snapshots, like GET /snapshots; creating more than `snapshotLimit` fails like the platform. */
  snapshots: Array<{ _id: string; name: string; description: string; createdAt: number }> = [];
  snapshotLimit = 4;
  /** Snapshots uploaded (moved here from another project). */
  snapshotUploads = 0;
  private snapshotTasks = new Map<string, Record<string, unknown>>();
  /** Simulator scenarios (GET/POST/DELETE /testing/simulations). */
  scenarios: Array<{ id: string; name: string; definition: Record<string, unknown> }> = [];
  /** Scheduled runs, with the body they were scheduled with. */
  batches: Array<{ id: string; scenarioId: string; body: Record<string, unknown> }> = [];
  /** Run outcomes per scenario name prefix (`cgy <name> `); default: every run succeeds. */
  simulatorOutcomes: Record<string, boolean[]> = {};
  /** Deleting an agent also removes the personas, as seen on the platform when a persona's agents are all deleted. */
  personasGoWithAgents = false;
  /** The most items a list returns per request (the platform's limit is 100). */
  maxPageSize = 100;
  /** The project's locales: referenceId and name, like GET /locales. */
  locales = [{ _id: 'f'.repeat(24), referenceId: 'locale-ref-en', name: 'en-US' }];
  /** Project settings, like GET /projects/{id}/settings (not in packages). */
  settings: Record<string, unknown> = sampleSettings();
  /** Knowledge stores, like GET /knowledgestores (not in packages). */
  knowledgeStores: Array<{ _id: string; name: string; referenceId: string; description?: string; language?: string }> = [];
  /** Sources per store _id, with their chunks; uploads are parsed as CTXT. */
  knowledgeSources: Record<string, Array<{ _id: string; name: string; type: string; status: string; description?: string; metaData?: Record<string, unknown>; chunks: Array<{ order: number; text: string; data?: Record<string, unknown> }> }>> = {};
  /** Knowledge uploads (file names), in order. */
  knowledgeUploads: string[] = [];
  /** Who changed a resource last, by referenceId: exports carry it as lastChangedBy / lastChanged. */
  changedBy: Record<string, { by: string; at: number }> = {};
  /** Users, like GET /users/{id}; `usersForbidden`: the key may not read them (403). */
  users: Record<string, { name: string; email: string }> = {};
  usersForbidden = false;
  /** Lexicons, like GET /lexicons (not in the fake's packages). The deploy record of an environment is one. */
  lexicons: Array<{ _id: string; name: string; description: string; referenceId: string }> = [];
  /** The key may not read or write lexicons (403). */
  lexiconsForbidden = false;
  /** Creating and changing lexicons fails (500); reading works. */
  lexiconWritesFail = false;
  /** Uploading a knowledge source fails (400): an apply stops in the middle of a store. */
  knowledgeUploadsFail = false;
  /** Uploading a package fails (400): an import stops before anything is imported. */
  packageUploadsFail = false;
  /** Reading lexicons fails with this status (an answer the CLI does not expect, e.g. 400). */
  lexiconReadStatus: number | undefined;
  /** Called when an export of the project starts (pull, plan, apply and its verification): a test changes the environment "meanwhile". */
  onExport: (() => void) | undefined;
  private uploaded = new Map<string, PackageFiles>();
  private server?: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: Error) => {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: error.message }));
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private current(): PackageFiles {
    if (!this.state) return this.pkg();
    // Like the platform, exports carry connection credentials, encrypted (buildPackage leaves them out).
    const files = buildPackage(this.state);
    const fieldsOf = new Map(this.state.filter((d) => d.type === 'connection').map((d) => [d.doc.referenceId, d.doc.fields]));
    for (const doc of Object.values(files) as Array<Record<string, unknown>>) {
      const fields = fieldsOf.get(doc.referenceId);
      if (doc.fields && fields && typeof fields === 'object') doc.fields = Object.fromEntries(Object.keys(fields).map((k) => [k, 'encrypted']));
      const changed = typeof doc.referenceId === 'string' ? this.changedBy[doc.referenceId] : undefined;
      if (changed) Object.assign(doc, { lastChangedBy: changed.by, lastChanged: changed.at });
    }
    return files;
  }

  private topLevel(): Array<{ _id: string; type: string; name?: string; referenceId?: string; isPrimary?: boolean }> {
    if (this.state) {
      return this.state
        .filter((d) => TOP_LEVEL.has(d.type))
        .map((d) => ({
          _id: dbId(d.key),
          type: d.type,
          name: String(d.doc.name ?? (d.doc.localizedData as Array<{ name?: string }> | undefined)?.[0]?.name ?? ''),
          referenceId: d.type === 'locale' ? undefined : (d.doc.referenceId as string),
          isPrimary: d.type === 'locale' ? Boolean(d.doc.primary) : undefined,
        }));
    }
    return Object.entries(this.pkg())
      .filter(([f]) => !/^(index\.json|chart|nodeData|flowSettings|flowState|intentTrainGroup|vgProjectSpeechSettings|locale)/.test(f))
      .map(([f, d]) => ({ _id: (d as { _id: string })._id, type: f.split('/')[0] as string }));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/^\/new\/v2\.0\//, '/v2.0/');
    this.requests.push(`${req.method} ${path}`);
    const send = (status: number, body?: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body));
    };
    const body = async (): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return Buffer.concat(chunks);
    };
    if (req.headers['x-api-key'] !== KEY) return send(401, { detail: 'Unauthorized' });

    if (path === `/v2.0/projects/${PROJECT_ID}`) return send(200, { _id: PROJECT_ID, name: 'Acme' });
    const user = path.match(/^\/v2\.0\/users\/(\w+)$/);
    if (user && req.method === 'GET') {
      if (this.usersForbidden) return send(403, { detail: 'Forbidden' });
      const u = this.users[user[1] as string];
      // Like the platform: the email is in `id`.
      return u ? send(200, { _id: user[1], id: u.email, name: u.name }) : send(404, { detail: 'Not found' });
    }
    if (path === `/v2.0/projects/${PROJECT_ID}/settings`) {
      if (req.method === 'GET') return send(200, this.settings);
      if (req.method === 'PATCH') {
        this.settings = { ...this.settings, ...(JSON.parse((await body()).toString()) as Record<string, unknown>), lastChanged: 3 };
        this.settingsPatches += 1;
        return send(204, '');
      }
    }
    if (path === `/v2.0/projects/${PROJECT_ID}/graph`) {
      const extra = [
        { _id: 'eeeeeeeeeeeeeeeeeeeeeeee', type: 'endpoint' },
        { _id: 'dddddddddddddddddddddddd', type: 'simulation' },
        ...this.knowledgeStores.map((k) => ({ _id: k._id, type: 'knowledgeStore' })),
        ...this.lexicons.map((l) => ({ _id: l._id, type: 'lexicon', name: l.name, referenceId: l.referenceId })),
      ];
      const graph: Record<string, unknown> = { [PROJECT_ID]: { resources: [...this.topLevel(), ...extra] } };
      if (url.searchParams.get('packages') === 'true') {
        for (const [pkgId, files] of this.uploaded) {
          graph[pkgId] = {
            resources: Object.entries(files)
              .filter(([f]) => f !== 'index.json' && TOP_LEVEL.has(f.split('/')[0] as string))
              .map(([f, d]) => {
                const doc = d as { _id: string; referenceId?: string; name?: string };
                return { _id: doc._id, type: f.split('/')[0], referenceId: f.startsWith('locale/') ? undefined : doc.referenceId, name: doc.name };
              }),
          };
        }
      }
      return send(200, graph);
    }

    // export
    // snapshots: creating and deleting are tasks
    if (path === '/v2.0/snapshots') {
      if (req.method === 'GET') return send(200, { items: [...this.snapshots].reverse() });
      if (req.method === 'POST') {
        const data = JSON.parse((await body()).toString()) as { name: string; description: string };
        const taskId = `task-snap-${this.snapshotTasks.size + 1}`;
        if (this.snapshots.length >= this.snapshotLimit) {
          this.snapshotTasks.set(taskId, { _id: taskId, status: 'error', failReason: 'Unable to create Snapshot. Limit of allowed Snapshots for this project has been exceeded. Please delete a Snapshot and try again' });
        } else {
          this.snapshots.push({ _id: `5${String(this.snapshotTasks.size + 1).padStart(23, '0')}`, name: data.name, description: data.description, createdAt: 1_000 + this.snapshotTasks.size });
          this.snapshotTasks.set(taskId, { _id: taskId, status: 'done', data: { properties: { name: data.name } } });
        }
        return send(202, { _id: taskId, status: 'queued' });
      }
    }
    // moving a snapshot: package, download link, download (a `csnap` file), upload into another project
    const snapPackage = path.match(/^\/v2\.0\/snapshots\/(\w+)\/(package|downloadlink)$/);
    if (snapPackage && req.method === 'POST') {
      if (!this.snapshots.some((x) => x._id === snapPackage[1])) return send(404, { detail: 'snapshot not found' });
      if (snapPackage[2] === 'downloadlink') return send(200, { downloadLink: `${this.baseUrl}/new/v2.0/snapshots/${snapPackage[1]}/downloadNFS/link` });
      const taskId = `task-snap-${this.snapshotTasks.size + 1}`;
      this.snapshotTasks.set(taskId, { _id: taskId, status: 'done' });
      return send(202, { _id: taskId, status: 'queued' });
    }
    const snapFile = path.match(/^\/v2\.0\/snapshots\/(\w+)\/downloadNFS\/link$/);
    if (snapFile) {
      const s = this.snapshots.find((x) => x._id === snapFile[1]);
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from(`csnap${JSON.stringify({ name: s?.name, description: s?.description })}`));
      return;
    }
    if (path === '/v2.0/snapshots/upload' && req.method === 'POST') {
      const form = await new Response(await body(), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
      const data = JSON.parse((await (form.get('file') as Blob).text()).replace(/^csnap/, '')) as { name: string; description: string };
      this.snapshotUploads++;
      const taskId = `task-snap-${this.snapshotTasks.size + 1}`;
      if (this.snapshots.length >= this.snapshotLimit) {
        this.snapshotTasks.set(taskId, { _id: taskId, status: 'error', failReason: 'Unable to upload Snapshot. Limit of allowed Snapshots for this project has been exceeded.' });
      } else {
        this.snapshots.push({ _id: `7${String(this.snapshotTasks.size + 1).padStart(23, '0')}`, name: data.name, description: data.description, createdAt: 1_000 + this.snapshotTasks.size });
        this.snapshotTasks.set(taskId, { _id: taskId, status: 'done' });
      }
      return send(202, { _id: taskId, status: 'queued' });
    }
    const snap = path.match(/^\/v2\.0\/snapshots\/(\w+)$/);
    if (snap && req.method === 'DELETE') {
      this.snapshots = this.snapshots.filter((x) => x._id !== snap[1]);
      const taskId = `task-snap-${this.snapshotTasks.size + 1}`;
      this.snapshotTasks.set(taskId, { _id: taskId, status: 'done' });
      return send(202, { _id: taskId, status: 'queued' });
    }
    const snapTask = path.match(/^\/v2\.0\/tasks\/(task-snap-\d+)$/);
    if (snapTask) return send(200, this.snapshotTasks.get(snapTask[1] as string));
    // the Simulator
    if (path === '/testing/simulations') {
      if (req.method === 'GET') return send(200, { data: this.scenarios.map((x) => ({ id: x.id, _id: x.id, name: x.name })), pagination: {} });
      if (req.method === 'POST') {
        const data = JSON.parse((await body()).toString()) as { name: string; projectReference?: string } & Record<string, unknown>;
        if (/[\\/:*?"<>|]/.test(data.name)) return send(400, { detail: 'Resource name must not contain the following characters' });
        if (data.projectReference !== PROJECT_ID) return send(400, { detail: 'projectReference is required' });
        const { name, ...definition } = data;
        delete definition.projectReference;
        const created = { id: `7${String(this.scenarios.length + this.batches.length + 1).padStart(23, '0')}`, name, definition };
        this.scenarios.push(created);
        return send(201, { ...created, _id: created.id, referenceId: 'uuid' });
      }
    }
    const scenarioPath = path.match(/^\/testing\/simulations\/(\w+)(\/schedule|\/batches\/(\w+)(\/runs)?)?$/);
    if (scenarioPath) {
      const [, sid, rest, bid, runsPath] = scenarioPath;
      const scenario = this.scenarios.find((x) => x.id === sid);
      if (!scenario) return send(404, { detail: 'scenario not found' });
      if (!rest && req.method === 'DELETE') {
        this.scenarios = this.scenarios.filter((x) => x.id !== sid);
        return send(204);
      }
      if (rest === '/schedule' && req.method === 'POST') {
        const batch = { id: `8${String(this.batches.length + 1).padStart(23, '0')}`, scenarioId: sid as string, body: JSON.parse((await body()).toString()) as Record<string, unknown> };
        this.batches.push(batch);
        return send(201, { id: batch.id, _id: batch.id, status: 'IN_PROGRESS' });
      }
      const batch = this.batches.find((b) => b.id === bid);
      if (batch && req.method === 'GET') {
        const runs = Number(batch.body.numberOfExecutions ?? 1);
        const prefix = Object.keys(this.simulatorOutcomes).find((p) => scenario.name.startsWith(p));
        const outcomes = Array.from({ length: runs }, (_, i) => (prefix ? (this.simulatorOutcomes[prefix]?.[i] ?? true) : true));
        if (!runsPath) return send(200, { id: batch.id, status: 'COMPLETED', batchMetrics: { runResults: { succeeded: outcomes.filter(Boolean).length, failed: outcomes.filter((o) => !o).length } } });
        const criteria = (scenario.definition.successCriteria ?? []) as Array<{ params: { name: string } }>;
        return send(200, {
          data: outcomes.map((ok, i) => ({
            id: `run-${i + 1}`,
            sequence: i + 1,
            totalTurns: 2,
            metrics: { success: ok, summary: ok ? 'Mission Accomplished.' : 'Mission failed.', results: criteria.map((c) => ({ criterion: { type: 'text', params: c.params }, achieved: ok, reason: ok ? 'It did.' : 'It did not.' })) },
          })),
        });
      }
    }
    if (req.method === 'POST' && path === '/v2.0/packages') {
      this.onExport?.();
      return send(202, { _id: 'task-export' });
    }
    if (path === '/v2.0/tasks/task-export') return send(200, { _id: 'task-export', status: 'done', data: { packageId: 'pkg-1' } });
    if (req.method === 'POST' && path === '/v2.0/packages/pkg-1/downloadlink') return send(200, { downloadLink: `${this.baseUrl}/download/pkg-1.zip` });
    if (path === '/download/pkg-1.zip') {
      res.writeHead(200, { 'content-type': 'application/zip' }).end(Buffer.from(zipPackage(this.current())));
      return;
    }

    // upload + import
    if (req.method === 'POST' && path === '/v2.0/packages/upload') {
      if (this.packageUploadsFail) return send(400, { detail: 'upload failed' });
      const form = await new Response(await body(), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
      const file = form.get('file') as Blob;
      const id = `upl${String(this.uploaded.size + 1).padStart(21, '0')}`;
      this.uploaded.set(id, unpack(new Uint8Array(await file.arrayBuffer())));
      return send(202, { _id: `task-upload-${id}` });
    }
    const uploadTask = path.match(/^\/v2\.0\/tasks\/task-upload-(\w+)$/);
    if (uploadTask) return send(200, { _id: 'x', status: 'done', data: { packageId: uploadTask[1] } });
    const merge = path.match(/^\/v2\.0\/packages\/(\w+)\/merge$/);
    if (req.method === 'POST' && merge) {
      const payload = JSON.parse((await body()).toString());
      this.merges.push(payload);
      this.applyMerge(this.uploaded.get(merge[1] as string) ?? {}, payload.resourceIds as string[]);
      return send(202, { _id: 'task-merge' });
    }
    if (path === '/v2.0/tasks/task-merge' || path === '/v2.0/tasks/task-delete') return send(200, { _id: 'x', status: 'done' });
    if (req.method === 'DELETE' && /^\/v2\.0\/packages\/[\w-]+$/.test(path)) {
      this.deletedPackages++;
      return send(202, { _id: 'task-delete' });
    }

    // flows, nodes (compile), connections (credentials)
    if (req.method === 'GET' && path === '/v2.0/flows') {
      return send(200, { items: (this.state ?? []).filter((d) => d.type === 'flow').map((d) => ({ _id: dbId(d.key), referenceId: d.doc.referenceId })) });
    }
    const nodes = path.match(/^\/v2\.0\/flows\/(\w+)\/chart\/nodes(?:\/(\w+))?$/);
    if (nodes) {
      const flow = (this.state ?? []).find((d) => d.type === 'flow' && dbId(d.key) === nodes[1]);
      const flowNodes = (this.state ?? []).filter((d) => d.type === 'nodeData' && d.doc.resourceReference === flow?.key);
      if (!nodes[2]) return send(200, { items: flowNodes.map((n) => ({ _id: dbId(n.key), type: n.doc.type })) });
      const node = flowNodes.find((n) => dbId(n.key) === nodes[2]);
      const config = (node?.doc.localizedData as Array<{ config: { code?: string } }> | undefined)?.[0]?.config;
      // Like the platform: code that does not compile is saved and marked, not refused.
      if (req.method === 'GET') return send(200, { label: node?.doc.label, config: { ...config, hasError: this.compiled.includes(String(node?.doc.label)) && /SYNTAX ERROR/.test(config?.code ?? '') } });
      if (req.method === 'PATCH') {
        this.compiled.push(String(node?.doc.label));
        return send(204);
      }
    }
    if (req.method === 'GET' && path === '/v2.0/connections') {
      return send(200, { items: (this.state ?? []).filter((d) => d.type === 'connection').map((d) => ({ _id: dbId(d.key), referenceId: d.doc.referenceId })) });
    }
    const conn = path.match(/^\/v2\.0\/connections\/(\w+)$/);
    if (req.method === 'PATCH' && conn) {
      const fields = JSON.parse((await body()).toString()).fields;
      this.credentialPatches.push({ id: conn[1] as string, fields });
      const doc = (this.state ?? []).find((d) => d.type === 'connection' && dbId(d.key) === conn[1]);
      if (doc) doc.doc.fields = fields;
      return send(204);
    }

    // lexicons (REST only)
    const lexicon = path.match(/^\/v2\.0\/lexicons(?:\/(\w+))?$/);
    if (lexicon) {
      if (this.lexiconsForbidden) return send(403, { detail: 'Forbidden' });
      if (req.method !== 'GET' && this.lexiconWritesFail) return send(500, { detail: 'Internal Server Error' });
      if (req.method === 'GET' && this.lexiconReadStatus) return send(this.lexiconReadStatus, { detail: 'Bad Request' });
      if (!lexicon[1] && req.method === 'GET') return send(200, this.page(this.lexicons, url));
      if (!lexicon[1] && req.method === 'POST') {
        const b = JSON.parse((await body()).toString()) as { name: string; description?: string };
        const created = { _id: `1e${String(this.lexicons.length + 1).padStart(22, '0')}`, name: b.name, description: b.description ?? '', referenceId: `lexicon-ref-${this.lexicons.length + 1}` };
        this.lexicons.push(created);
        return send(201, created);
      }
      const found = this.lexicons.find((l) => l._id === lexicon[1]);
      if (!found) return send(404, { detail: 'lexicon not found' });
      if (req.method === 'GET') return send(200, found);
      if (req.method === 'PATCH') {
        const b = JSON.parse((await body()).toString()) as Record<string, unknown>;
        // Like the API: a change without the name fails (500).
        if (typeof b.name !== 'string') return send(500, { detail: 'Internal Server Error' });
        Object.assign(found, b);
        return send(204);
      }
    }

    // endpoints (REST only) and locales
    if (req.method === 'GET' && path === '/v2.0/locales') return send(200, { items: this.locales });
    if (req.method === 'POST' && path === '/v2.0/locales') {
      const b = JSON.parse((await body()).toString()) as { name: string; nluLanguage: string };
      this.locales.push({ _id: `${this.locales.length}`.repeat(24).slice(0, 24), referenceId: `locale-ref-${b.name}`, name: b.name });
      this.state = [...(this.state ?? []), { key: `locale:${b.name}`, type: 'locale', doc: { name: b.name, nluLanguage: b.nluLanguage, primary: false } }].sort((x, y) => x.key.localeCompare(y.key));
      return send(201, { name: b.name });
    }
    if (req.method === 'GET' && path === '/v2.0/largelanguagemodels') {
      return send(200, this.page((this.state ?? []).filter((d) => d.type === 'largeLanguageModel').map((d) => ({ referenceId: d.doc.referenceId, modelType: d.doc.modelType ?? 'gpt-4o-mini' })), url));
    }
    if (req.method === 'GET' && path === '/v2.0/knowledgestores') return send(200, { items: this.knowledgeStores });
    if (req.method === 'POST' && path === '/v2.0/knowledgestores') {
      const data = JSON.parse((await body()).toString()) as { name: string; description?: string; language?: string };
      const n = this.knowledgeStores.length + 1;
      const created = { _id: `c${String(n).padStart(23, '0')}`, name: data.name, referenceId: `created-store-${n}`, description: data.description, language: data.language };
      this.knowledgeStores.push(created);
      this.knowledgeSources[created._id] = [];
      return send(201, created);
    }
    const ks = path.match(/^\/v2\.0\/knowledgestores\/(\w+)(?:\/sources(?:\/(\w+))?(?:\/(chunks))?)?$/);
    if (ks) {
      const [, storeId, sourceId, chunks] = ks as unknown as [string, string, string | undefined, string | undefined];
      const store = this.knowledgeStores.find((x) => x._id === storeId);
      if (!store) return send(404, { detail: 'store not found' });
      const sources = (this.knowledgeSources[storeId] ??= []);
      if (!path.includes('/sources')) {
        if (req.method === 'PATCH') Object.assign(store, JSON.parse((await body()).toString()));
        if (req.method === 'DELETE') {
          this.knowledgeStores = this.knowledgeStores.filter((x) => x !== store);
          delete this.knowledgeSources[storeId];
        }
        return send(200, store);
      }
      if (sourceId === 'upload' && req.method === 'POST') {
        if (this.knowledgeUploadsFail) return send(400, { detail: 'upload failed' });
        const form = await new Response(await body(), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
        const file = form.get('file') as File;
        if (file.type !== 'application/octet-stream') return send(400, { detail: 'empty file' });
        const parsed = parseCtxt(await file.text());
        this.knowledgeUploads.push(file.name);
        sources.push({ _id: `s${String(this.knowledgeUploads.length).padStart(23, '0')}`, name: file.name, type: 'ctxt', status: 'ready', metaData: parsed.tags ? { tags: parsed.tags } : {}, chunks: parsed.chunks.map((c, i) => ({ order: i, ...c })) });
        return send(202, { _id: 'task', status: 'queued' });
      }
      if (!sourceId) return send(200, { items: sources.map(({ chunks: c, ...rest }) => ({ ...rest, chunkCount: c.length })) });
      const source = sources.find((x) => x._id === sourceId);
      if (!source) return send(404, { detail: 'source not found' });
      if (chunks) return send(200, { items: source.chunks });
      if (req.method === 'PATCH') Object.assign(source, JSON.parse((await body()).toString()));
      if (req.method === 'DELETE') this.knowledgeSources[storeId] = sources.filter((x) => x !== source);
      return send(200, source);
    }
    if (path === '/v2.0/endpoints') {
      if (req.method === 'GET') return send(200, this.page(this.endpoints.map((e) => ({ _id: e._id, name: e.name, channel: e.channel })), url));
      if (req.method === 'POST') {
        const data = JSON.parse((await body()).toString()) as Record<string, unknown>;
        delete data.projectId;
        const created = { ...data, _id: `e${String(this.endpoints.length + 1).padStart(23, '0')}`, URLToken: `token-${this.endpoints.length + 1}`, entrypoint: PROJECT_ID, createdAt: 1, lastChanged: 1 };
        this.endpoints.push(created);
        return send(201, created);
      }
    }
    const ep = path.match(/^\/v2\.0\/endpoints\/(\w+)$/);
    if (ep) {
      const at = this.endpoints.findIndex((e) => e._id === ep[1]);
      if (at < 0) return send(404, { detail: 'not found' });
      if (req.method === 'GET') return send(200, this.endpoints[at]);
      if (req.method === 'PATCH') {
        this.endpoints[at] = { ...this.endpoints[at], ...(JSON.parse((await body()).toString()) as Record<string, unknown>), lastChanged: 2 };
        return send(204);
      }
      if (req.method === 'DELETE') {
        this.endpoints.splice(at, 1);
        return send(204);
      }
    }

    // deletes
    if (req.method === 'DELETE') {
      for (const [prefix, type] of Object.entries(DELETE_ROUTES)) {
        if (!path.startsWith(prefix)) continue;
        const id = path.slice(prefix.length);
        const doc = (this.state ?? []).find((d) => d.type === type && dbId(d.key) === id);
        if (!doc) return send(404, { detail: 'not found' });
        if (type === 'largeLanguageModel' && doc.doc.isDefault) return send(400, { detail: 'Can not delete the default LLM.' });
        this.state = (this.state ?? []).filter((d) => d.key !== doc.key && d.doc.resourceReference !== doc.key && d.doc.flowReference !== doc.key && !d.key.endsWith(`@${doc.key}`));
        if (this.personasGoWithAgents && type === 'aiAgentV2') this.state = this.state.filter((d) => d.type !== 'aiAgentV2Persona');
        return send(204);
      }
    }
    return send(404, { detail: `no route ${req.method} ${path}` });
  }

  /** One page of a list, like the core API: `limit` items and a `nextCursor` while there are more. */
  private page<T>(items: T[], url: URL): { items: T[]; total: number; nextCursor: string | null } {
    const size = Math.min(Number(url.searchParams.get('limit') ?? 25), this.maxPageSize);
    const start = Number(url.searchParams.get('next') ?? 0);
    return { items: items.slice(start, start + size), total: items.length, nextCursor: start + size < items.length ? String(start + size) : null };
  }

  /** Import: selected resources replace their namesakes (by key); flows bring their parts. */
  private applyMerge(files: PackageFiles, selected: string[]): void {
    const docs = normalizePackage(files);
    const byId = new Map(Object.entries(files).filter(([f]) => f !== 'index.json').map(([, d]) => [(d as { _id: string })._id, d as { referenceId?: string }]));
    const selectedRefs = new Set(selected.map((id) => byId.get(id)?.referenceId).filter(Boolean));
    const chosenKeys = new Set(
      docs
        .filter((d) => {
          if (d.type === 'locale') return false;
          if (TOP_LEVEL.has(d.type)) return selectedRefs.has(d.doc.referenceId as string);
          return true; // flow parts and settings come with their flow
        })
        .map((d) => d.key),
    );
    const incoming = docs.filter((d) => chosenKeys.has(d.key));
    // A replaced flow loses its old parts.
    const replacedFlows = new Set(incoming.filter((d) => d.type === 'flow').map((d) => d.key));
    const belongsToReplacedFlow = (d: NormalizedDoc) =>
      replacedFlows.has(String(d.doc.resourceReference ?? d.doc.flowReference ?? '')) || [...replacedFlows].some((f) => d.key.endsWith(`@${f}`));
    const kept = (this.state ?? []).filter((d) => !chosenKeys.has(d.key) && !belongsToReplacedFlow(d));
    this.state = [...kept, ...incoming].sort((a, b) => a.key.localeCompare(b.key));
  }
}
