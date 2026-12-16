import { CgyError, ExitCode } from '../errors.js';
import { slug } from './files.js';
import type { NormalizedDoc } from './normalize.js';

/**
 * Endpoints as files (SPEC.md §6) and back. Pure: no I/O.
 *
 * Endpoints have no referenceId (ADR 0001 P11), so they are identified by
 * name, never put in packages, and deployed through the REST API. They refer
 * to their agent (`agentId`) and flow (`flowId`) by referenceId, which is the
 * same everywhere; only the locale is rewritten (by name), because each
 * project has its own locale referenceId.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Fields that belong to one environment or are computed by the platform. */
const VOLATILE = [
  '_id',
  'URLToken',
  // Which project or release snapshot the endpoint serves, and whether it uses the project's
  // connections instead of the snapshot's: set per environment by `cgy release`.
  'entrypoint',
  'overrideSnapshotConnections',
  'createdAt',
  'createdBy',
  'lastChanged',
  'lastChangedBy',
  'projectReference',
  'projectId',
  'organisationReference',
  'organisationId',
  // A copy of the organisation's settings, not the endpoint's.
  'orgDataPrivacySettings',
];

/** Transformer switches, e.g. inputTransformerEnabled. */
const TRANSFORMER_SWITCH = /TransformerEnabled$/;
/** The switches every platform version knows; a missing one is sent as off. */
const TRANSFORMER_SWITCHES = ['inputTransformerEnabled', 'outputTransformerEnabled', 'finalPingTransformerEnabled'];

/** Settings fields that hold secrets: written as ${env:…} placeholders, never as values. */
const SECRET_FIELD = /(token|secret|password|api_?key|private_?key)/i;

/** CGY_ENDPOINT_<NAME>_<FIELD>, e.g. "Webchat" + pageToken -> CGY_ENDPOINT_WEBCHAT_PAGETOKEN. */
export function endpointVariable(name: string, field: string): string {
  const up = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `CGY_ENDPOINT_${up(slug(name, 'endpoint'))}_${up(field)}`;
}

export function endpointKey(name: string): string {
  return `endpoint:${name}`;
}

/** An endpoint as read from the API → a normalized document. */
/** `locales`: locale referenceId → name, for this project. */
export function normalizeEndpoint(raw: Obj, locales: Map<string, string>): NormalizedDoc {
  const doc: Obj = structuredClone(raw);
  for (const f of VOLATILE) delete doc[f];
  const name = String(doc.name ?? '');

  if (typeof doc.localeId === 'string' && doc.localeId) {
    const locale = locales.get(doc.localeId);
    if (locale) doc.localeId = `locale:${locale}`;
  }
  if (isObj(doc.transformer)) {
    delete doc.transformer.transpiledTransformer;
    // Switches that are off are left out: platform versions differ in which ones they store.
    for (const k of Object.keys(doc.transformer)) if (TRANSFORMER_SWITCH.test(k) && doc.transformer[k] === false) delete doc.transformer[k];
  }
  if (typeof doc.dashbotApikey === 'string' && doc.dashbotApikey) doc.dashbotApikey = `\${env:${endpointVariable(name, 'dashbotApikey')}}`;
  if (isObj(doc.settings)) doc.settings = hideSecrets(doc.settings, name, '');
  return { key: endpointKey(name), type: 'endpoint', doc };
}

function hideSecrets(settings: Obj, name: string, prefix: string): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(settings)) {
    const field = prefix ? `${prefix}_${k}` : k;
    if (typeof v === 'string' && v && SECRET_FIELD.test(k)) out[k] = `\${env:${endpointVariable(name, field)}}`;
    else if (isObj(v)) out[k] = hideSecrets(v, name, field);
    else out[k] = v;
  }
  return out;
}

/**
 * A loaded endpoint file (placeholders already resolved) → the body for
 * POST/PATCH /endpoints. `locales`: locale name → referenceId in the target
 * project. Never sends `entrypoint` or `overrideSnapshotConnections`: the
 * platform sets them on create, and releases change them.
 */
export function endpointBody(doc: Obj, locales: Map<string, string>): Obj {
  const body: Obj = structuredClone(doc);
  delete body.$kind;
  delete body.entrypoint;
  delete body.overrideSnapshotConnections;
  if (isObj(body.transformer)) {
    for (const k of TRANSFORMER_SWITCHES) if (!(k in body.transformer)) body.transformer[k] = false;
  }
  if (typeof body.localeId === 'string' && body.localeId.startsWith('locale:')) {
    const name = body.localeId.slice('locale:'.length);
    const id = locales.get(name);
    if (!id) throw new CgyError(`Endpoint '${String(body.name)}': the project has no locale '${name}'`, ExitCode.Error, { code: 'apply.endpoint_locale' });
    body.localeId = id;
  }
  return body;
}
