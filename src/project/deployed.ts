import { ApiError, type ApiClient } from '../api/client.js';
import { readDeployRecord, type DeployRecord } from '../api/deploy-record.js';
import { deployedCommit, deployedTag, gitState, isAncestor, recordedCommit, type DeployedCommit, type TaggedCommit } from './git.js';

/**
 * The commit last applied to an environment (SPEC.md R14, §9): the base for
 * drift, pull and release, once settled (`settleDeployed`). The environment's deploy record decides; the
 * clone's `cgy/deployed/<env>` tag is used only when the environment has no
 * record (deployed by a version that set just the tag, or never deployed).
 * A clone's tag can be missing or behind; the record is the same for all.
 */
export interface DeployedState {
  /** The deployed commit, when it is known and this clone has it. */
  base?: DeployedCommit;
  /** Without `base`: why not. */
  reason?: string;
  /** The environment's deploy record, if it has one. */
  record?: DeployRecord;
  /**
   * This clone's tag, when it points at a descendant of the record's commit:
   * a deploy that moved the tag and not the record (a cgy version that only
   * sets the tag, or an apply that could not write the record). A tag alone
   * proves nothing, it can as well be left over from before an older commit
   * was applied: `settleDeployed` decides by the environment's content.
   */
  newerTag?: TaggedCommit;
  /**
   * The record's commit is not in this clone; this is the clone's tag, the
   * last deploy this clone knows. `pull` can merge from it.
   */
  earlierTag?: TaggedCommit;
}

/**
 * The commit the environment is, once the environment was read
 * (`settleDeployed`): `base` is the record's commit, or the newer one of this
 * clone's tag whose changes the environment has. Every command that uses the
 * deployed commit takes this, so they all use the same one.
 */
export type SettledDeployed = Omit<DeployedState, 'newerTag'> & {
  settled: true;
  /** The record's commit, when `base` is this clone's newer tag. */
  recorded?: DeployedCommit;
};

export interface DeployedNotes {
  debug?: (message: string) => void;
  /**
   * For commands that only read (`status`, `plan`): a record that cannot be
   * read is reported here, and the clone's tag decides. Without it the error
   * is thrown: a command that changes something must not go on with a tag
   * that may be behind.
   */
  unread?: (message: string) => void;
}

export async function deployedState(api: ApiClient, projectId: string, root: string, environment: string, notes: DeployedNotes = {}): Promise<DeployedState> {
  let record: DeployRecord | undefined;
  try {
    record = await readDeployRecord(api, projectId, environment);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    // A key that may not read lexicons: the tag decides, as it did before there was a record.
    if (error.status === 403 || error.status === 404) notes.debug?.(`deploy record of '${environment}' not read: ${error.message}`);
    else if (notes.unread) notes.unread(`The deploy record of '${environment}' could not be read (${error.message}): this clone's ${deployedTag(environment)} tag is used instead, which can be behind.`);
    else throw error;
  }
  const tag = await deployedCommit(root, environment);
  if (!record) {
    if (tag) return { base: tag };
    return {
      reason: `nothing was deployed to '${environment}' by cgy yet (no deploy record there, no ${deployedTag(environment)} tag here; if it was, fetch the tags: git fetch --tags --force)`,
    };
  }
  if (!record.commit) {
    return { record, reason: `the last apply to '${environment}' did not deploy a commit (uncommitted changes, or no git repository), so what is deployed is not a commit: apply from a clean commit once` };
  }
  const base = await recordedCommit(root, record.commit);
  if (base) {
    const newer = tag && tag.commit !== base.commit && (await isAncestor(root, base.commit, tag.commit));
    return { record, base, ...(newer ? { newerTag: tag } : {}) };
  }
  const where = (await gitState(root)).repository ? 'is not in this clone: fetch it (git fetch, or git fetch --unshallow in a shallow clone)' : 'cannot be read: this is not a git repository';
  return { record, reason: `the commit deployed to '${environment}' (${record.commit.slice(0, 7)}, recorded in the environment) ${where}`, ...(tag ? { earlierTag: tag } : {}) };
}
