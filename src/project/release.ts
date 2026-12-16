import { CgyError, ExitCode } from '../errors.js';
import type { Snapshot } from '../api/snapshots.js';

/**
 * Releases (SPEC.md §7, §8): a snapshot of the environment named after the
 * deployed commit, which the environment's endpoints then serve. Rollback
 * points them at the previous release. Pure: no I/O.
 */

/** Snapshot names allow letters, digits, spaces, `-`, `_` and `.` (no `/` or `:`). */
export function releaseName(environment: string, commit: string, at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13); // 20261129-1205
  return `cgy ${environment} ${commit.slice(0, 7)} ${stamp}`;
}

/** The description records environment and commit, so releases can be told apart from other snapshots. */
export function releaseDescription(environment: string, commit: string, subject: string): string {
  return `cgy release: env=${environment} commit=${commit} ${subject}`.slice(0, 500);
}

export interface Release extends Snapshot {
  /** The environment the release was made in: another one's when it was moved here (`release --from`). */
  environment: string;
  commit: string;
}

const DESCRIPTION = /^cgy release: env=(\S+) commit=([0-9a-f]{7,40})/;

/**
 * The environment's release snapshots, oldest first: its own, and those
 * moved here from the environments in `movedFrom` (`release --from`), which
 * keep the description they were made with.
 */
export function releasesOf(snapshots: Snapshot[], environment: string, movedFrom: string[] = []): Release[] {
  const out: Release[] = [];
  for (const s of snapshots) {
    const m = DESCRIPTION.exec(s.description);
    if (m && (m[1] === environment || movedFrom.includes(m[1] as string))) out.push({ ...s, environment: m[1] as string, commit: m[2] as string });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
}

/** Endpoints and what they serve: `entrypoint` is the project's id or a snapshot's. */
export interface EndpointTarget {
  _id: string;
  name: string;
  entrypoint: string;
  /** The endpoint uses its project's connections, not the snapshot's (credentials stay per environment). */
  overrideSnapshotConnections: boolean;
}

/** The endpoints a release switches: the configured names, or all. Unknown names are an error. */
export function endpointsInScope(all: EndpointTarget[], names: string[] | undefined, environment: string, key: 'endpoints' | 'candidate' = 'endpoints'): EndpointTarget[] {
  if (!names) {
    if (all.length === 0) throw new CgyError(`'${environment}' has no endpoints to release to`, ExitCode.Error, { code: 'release.no_endpoints' });
    return all;
  }
  const missing = names.filter((n) => !all.some((e) => e.name === n));
  if (missing.length > 0) {
    throw new CgyError(`Endpoints in cognigy.yaml (environments.${environment}.release.${key}) that '${environment}' does not have: ${missing.join(', ')}`, ExitCode.Error, {
      code: 'release.unknown_endpoint',
      details: { missing, endpoints: all.map((e) => e.name) },
    });
  }
  return all.filter((e) => names.includes(e.name));
}

/**
 * The endpoints customers use and the candidate endpoints that get a release
 * first (`release.candidate`). Customer endpoints are `release.endpoints`, or
 * all endpoints but the candidates.
 */
export function releaseScope(all: EndpointTarget[], release: { endpoints?: string[]; candidate?: string[] }, environment: string): { customer: EndpointTarget[]; candidate: EndpointTarget[] } {
  const candidate = release.candidate ? endpointsInScope(all, release.candidate, environment, 'candidate') : [];
  const rest = all.filter((e) => !candidate.includes(e));
  const customer = release.endpoints ? endpointsInScope(all, release.endpoints, environment) : rest;
  if (customer.length === 0) throw new CgyError(`'${environment}' has no endpoints for customers besides the candidates`, ExitCode.Error, { code: 'release.no_endpoints' });
  return { customer, candidate };
}

/**
 * A candidate that is replaced before it was promoted: the release the
 * candidate endpoints serve, when the customer endpoints never served it and
 * it is newer than what they serve. Deleted, so rollback (to the release
 * before the current one) never lands on a release customers never had.
 */
export function unpromoted(staged: Release | undefined, live: Release | undefined): Release | undefined {
  if (!staged || staged._id === live?._id) return undefined;
  if (live && staged.createdAt < live.createdAt) return undefined;
  return staged;
}

/**
 * The release the endpoints serve now: one release for all of them, none
 * (they serve the project), or mixed (an error: rollback would be ambiguous).
 */
export function currentRelease(endpoints: EndpointTarget[], releases: Release[], environment: string): Release | undefined {
  const serving = new Set(endpoints.map((e) => e.entrypoint));
  if (serving.size > 1) {
    throw new CgyError(`The endpoints in '${environment}' serve different versions: ${endpoints.map((e) => `${e.name} → ${releases.find((r) => r._id === e.entrypoint)?.name ?? e.entrypoint}`).join(', ')}`, ExitCode.Error, {
      code: 'release.mixed',
      hint: "Run 'cgy release' to put them all on one release.",
    });
  }
  const [id] = [...serving];
  return releases.find((r) => r._id === id);
}

/** Rollback target: the release before the current one, or the one for a given commit (prefix). */
export function rollbackTarget(releases: Release[], current: Release | undefined, to: string | undefined, environment: string): Release {
  if (to) {
    const matches = releases.filter((r) => r.commit.startsWith(to) || r.name === to);
    const latest = matches.at(-1);
    if (!latest) throw new CgyError(`No release of '${environment}' for '${to}'`, ExitCode.Error, { code: 'rollback.not_found', details: { releases: releases.map((r) => r.name) } });
    return latest;
  }
  if (!current) {
    throw new CgyError(`The endpoints in '${environment}' do not serve a release, so there is nothing to roll back from`, ExitCode.Error, {
      code: 'rollback.no_release',
      hint: 'Pass --to <commit> to switch them to a release.',
    });
  }
  const before = releases.filter((r) => r.createdAt < current.createdAt || (r.createdAt === current.createdAt && r.name < current.name));
  const previous = before.at(-1);
  if (!previous) throw new CgyError(`'${current.name}' is the oldest release of '${environment}' that is kept`, ExitCode.Error, { code: 'rollback.no_previous' });
  return previous;
}

/**
 * Release snapshots to delete: all but the newest `keep`, never one an
 * endpoint serves (whatever environment's endpoints) and never `protect`.
 */
export function prunable(releases: Release[], keep: number, inUse: Set<string>, protect: Set<string> = new Set()): Release[] {
  const kept = new Set(releases.slice(-keep).map((r) => r._id));
  return releases.filter((r) => !kept.has(r._id) && !inUse.has(r._id) && !protect.has(r._id));
}

/** What a set of endpoints serves, for `cgy status`: never throws. */
export type Serving =
  | { kind: 'release'; name: string; commit: string }
  | { kind: 'project' }
  | { kind: 'snapshot'; id: string }
  | { kind: 'mixed'; endpoints: Array<{ name: string; serves: string }> }
  | { kind: 'none' };

export function serving(endpoints: EndpointTarget[], releases: Release[], projectId: string): Serving {
  const ids = [...new Set(endpoints.map((e) => e.entrypoint))];
  const label = (id: string) => (id === projectId ? 'the project' : (releases.find((r) => r._id === id)?.name ?? `snapshot ${id}`));
  if (ids.length === 0) return { kind: 'none' };
  if (ids.length > 1) return { kind: 'mixed', endpoints: endpoints.map((e) => ({ name: e.name, serves: label(e.entrypoint) })) };
  const [id] = ids as [string];
  if (id === projectId) return { kind: 'project' };
  const r = releases.find((x) => x._id === id);
  return r ? { kind: 'release', name: r.name, commit: r.commit } : { kind: 'snapshot', id };
}

/**
 * The environments whose releases can have been moved into this one's
 * project: all others but those on the same project (whose snapshots are
 * their own).
 */
export function movedFrom(environments: Record<string, { baseUrl: string; projectRef: string }>, environment: string): string[] {
  const self = environments[environment];
  return Object.entries(environments)
    .filter(([name, e]) => name !== environment && !(self && e.baseUrl === self.baseUrl && e.projectRef === self.projectRef))
    .map(([name]) => name);
}

/** A connection a release uses, from the files of its commit. */
export interface ReleaseConnection {
  name: string;
  referenceId: string;
}

/**
 * Connections of the release the target project does not have. Endpoints
 * replace a snapshot's connections with their project's by `referenceId`;
 * one the project does not have stays the snapshot's, so the target would
 * run with the source environment's credentials.
 */
export function missingConnections(release: ReleaseConnection[], target: Array<{ referenceId: string }>): ReleaseConnection[] {
  const have = new Set(target.map((c) => c.referenceId));
  return release.filter((c) => !have.has(c.referenceId));
}

/**
 * Files whose overrides (cognigy.yaml `overrides`) differ between two
 * environments. A release moved from one to the other carries the source's
 * values for them. Endpoints are left out: snapshots do not contain them.
 */
export function overrideDifferences(overrides: Record<string, Record<string, Record<string, unknown>>>, from: string, to: string): string[] {
  const a = overrides[from] ?? {};
  const b = overrides[to] ?? {};
  const same = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((file) => !file.startsWith('endpoints/') && !same(a[file], b[file]))
    .sort();
}
