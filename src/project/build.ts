import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import type { PackageFiles } from '../api/packages.js';
import type { NormalizedDoc } from './normalize.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface BuildOptions {
  name?: string;
  /** Platform version to record in index.json, e.g. "2026.24.1". */
  cognigyVersion?: string;
  /** Id generators, injectable for tests. */
  newObjectId?: () => string;
  newUuid?: () => string;
}

/** Set through the API, never in a package: endpoints (no referenceId) and project settings (spike K5). */
export const NOT_PACKAGED = new Set(['endpoint', 'projectSettings']);

export function newObjectId(): string {
  const seconds = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  return `${seconds}${randomBytes(8).toString('hex')}`;
}

/**
 * Documents -> package files (the inverse of normalizePackage): every stable
 * key that stood for a package-local id gets a fresh id, locales get a fresh
 * referenceId, compiled code is left out (the platform compiles; ADR 0001 P14).
 */
export function buildPackage(all: NormalizedDoc[], options: BuildOptions = {}): PackageFiles {
  const docs = all.filter((d) => !NOT_PACKAGED.has(d.type));
  const objectId = options.newObjectId ?? newObjectId;
  const uuid = options.newUuid ?? randomUUID;

  const ids = new Map<string, string>();
  for (const d of docs) ids.set(d.key, objectId());
  for (const d of docs) {
    if (d.type === 'locale') ids.set(`localeRef:${String(d.doc.name)}`, uuid());
    if (d.type === 'chart' && Array.isArray(d.doc.relations)) {
      for (const rel of d.doc.relations) if (isObj(rel) && typeof rel._id === 'string') ids.set(rel._id, objectId());
    }
  }

  const files: PackageFiles = {};
  for (const d of docs) {
    const id = ids.get(d.key) as string;
    const doc = replaceKeys(structuredClone(d.doc), ids, id) as Obj;
    doc._id = id;
    if (d.type === 'locale') doc.referenceId = ids.get(`localeRef:${String(d.doc.name)}`);
    // No credentials: the import decrypts every field with the exporting installation's key, so
    // anything else fails. apply sets them through the API after importing the connection.
    if (d.type === 'connection') doc.fields = {};
    files[`${d.type}/${id}`] = doc;
  }

  const body = JSON.stringify(Object.keys(files).sort().map((k) => files[k]));
  files['index.json'] = {
    ...(options.cognigyVersion ? { cognigyVersion: options.cognigyVersion } : {}),
    type: 'package',
    createdAt: new Date().toISOString(),
    name: options.name ?? 'cgy-build',
    description: 'Built by the NiCE Cognigy CLI from project files',
    resourcesHash: createHash('sha256').update(body).digest('hex'),
    skippedResources: [],
    partial: false,
    missingTypes: [],
  };
  return files;
}

function replaceKeys(value: unknown, ids: Map<string, string>, ownId: string): unknown {
  if (Array.isArray(value)) return value.map((v) => replaceKeys(v, ids, ownId));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceKeys(v, ids, ownId)]));
  if (typeof value === 'string') {
    const id = ids.get(value);
    if (id) return id;
    // A singleton's own id inside it (normalize.ts wrote it as "@project").
    if (value.endsWith('/@project')) return `${value.slice(0, -'@project'.length)}${ownId}`;
  }
  return value;
}

export function zipFiles(files: PackageFiles): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, doc]) => [name, strToU8(JSON.stringify(doc))])));
}
