import { execFile, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 });
    // Only trailing whitespace: `git status --porcelain` lines can start with a space.
    return stdout.trimEnd();
  } catch {
    return undefined;
  }
}

/** Tag that records the commit last applied to an environment (SPEC.md R14). */
export function deployedTag(environment: string): string {
  return `cgy/deployed/${environment}`;
}

/** Tag that records the commit an environment's endpoints serve as a release. */
export function releasedTag(environment: string): string {
  return `cgy/released/${environment}`;
}

/** Points the environment's released tag at `commit` (the commit may not be HEAD). */
export async function tagReleased(cwd: string, environment: string, commit: string): Promise<boolean> {
  return (await git(cwd, ['tag', '-f', releasedTag(environment), commit])) !== undefined;
}

export interface GitState {
  repository: boolean;
  branch?: string;
  head?: string;
  /** Uncommitted changes in the working tree. */
  dirty?: boolean;
}

export async function gitState(cwd: string): Promise<GitState> {
  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return { repository: false };
  const [branch, head, status] = await Promise.all([
    // symbolic-ref also works before the first commit (rev-parse --abbrev-ref does not)
    git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']),
    git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(cwd, ['status', '--porcelain']),
  ]);
  return { repository: true, branch, head: head || undefined, dirty: Boolean(status) };
}

/** Paths under `folders` with uncommitted changes (tracked or untracked). Empty outside a git repository. */
export async function uncommittedPaths(cwd: string, folders: string[]): Promise<string[]> {
  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return [];
  const out = await git(cwd, ['status', '--porcelain', '--untracked-files=all', '--', ...folders]);
  return (out ?? '')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3));
}

interface CommitInfo {
  commit: string;
  subject: string;
  date: string;
}

/**
 * A deployed commit and where it is recorded: in the environment (its deploy
 * record), or only as this clone's `cgy/deployed/<env>` tag. Only the latter
 * names a tag: the clone may not have one for a recorded commit.
 */
export type DeployedCommit = (CommitInfo & { source: 'environment' }) | TaggedCommit;

/** A deployed commit known from this clone's tag. */
export type TaggedCommit = CommitInfo & { source: 'tag'; tag: string };

/** The commit the environment's deployed tag points at in this clone, if any. */
export async function deployedCommit(cwd: string, environment: string): Promise<TaggedCommit | undefined> {
  const tag = deployedTag(environment);
  const info = await describeCommit(cwd, `refs/tags/${tag}`);
  return info && { ...info, source: 'tag', tag };
}

/** The commit of the environment's deploy record, if this clone has it. */
export async function recordedCommit(cwd: string, commit: string): Promise<DeployedCommit | undefined> {
  const info = await describeCommit(cwd, `${commit}^{commit}`);
  return info && { ...info, source: 'environment' };
}

async function describeCommit(cwd: string, rev: string): Promise<CommitInfo | undefined> {
  const line = await git(cwd, ['log', '-1', '--format=%H%x00%s%x00%cI', rev, '--']);
  if (!line) return undefined;
  const [commit = '', subject = '', date = ''] = line.split('\0');
  return { commit, subject, date };
}

/**
 * HEAD, when it is what an apply deploys: `paths` (the resource folders and
 * the config file) have no uncommitted changes. Other files in the repository
 * do not matter: they are not deployed. Without `commit`: why not.
 */
export async function deployedHead(cwd: string, paths: string[]): Promise<{ commit?: string; reason?: string }> {
  // Not gitState: it runs git status over the whole repository, and only `paths` matter here.
  if ((await git(cwd, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return { reason: 'not a git repository' };
  const head = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head) return { reason: 'no commits yet' };
  if ((await uncommittedPaths(cwd, paths)).length > 0) return { reason: 'uncommitted changes: what was deployed is not a commit' };
  return { commit: head };
}

/**
 * Points the environment's deployed tag at `head` (SPEC.md R14): what an
 * apply deployed, from `deployedHead`. Without its commit, the tag is not set
 * and the reason is passed on.
 */
export async function tagDeployed(cwd: string, environment: string, head: { commit?: string; reason?: string }): Promise<{ tagged: boolean; reason?: string; commit?: string }> {
  if (!head.commit) return { tagged: false, reason: head.reason };
  const ok = await git(cwd, ['tag', '-f', deployedTag(environment), head.commit]);
  return ok === undefined ? { tagged: false, reason: 'git tag failed' } : { tagged: true, commit: head.commit };
}

/**
 * Whether a branch of a remote has `commit`, as far as this clone knows (its
 * remote-tracking branches). Undefined when the repository has no remote.
 */
export async function onRemote(cwd: string, commit: string): Promise<boolean | undefined> {
  if (!(await git(cwd, ['remote']))) return undefined;
  const refs = await git(cwd, ['for-each-ref', '--count=1', '--contains', commit, 'refs/remotes']);
  return refs === undefined ? undefined : refs !== '';
}

/**
 * Text of the files under `folders` at `commit`, paths relative to `cwd` (the
 * project root, which may be a subfolder of the repository). Undefined when the
 * commit cannot be read (not a repository, or the commit is not fetched).
 */
export async function filesAtCommit(cwd: string, commit: string, folders: string[]): Promise<Map<string, string> | undefined> {
  const listed = await git(cwd, ['ls-tree', '-r', '-z', '--name-only', commit, '--', ...folders]);
  if (listed === undefined) return undefined;
  const paths = listed.split('\0').filter(Boolean);
  const out = new Map<string, string>();
  if (paths.length === 0) return out;
  const blobs = await catFiles(cwd, paths.map((p) => `${commit}:./${p}`));
  if (!blobs) return undefined;
  paths.forEach((p, i) => {
    const text = blobs[i];
    if (text !== undefined) out.set(p, text);
  });
  return out;
}

/** `git cat-file --batch`: the content of each object, undefined for missing ones. */
function catFiles(cwd: string, specs: string[]): Promise<Array<string | undefined> | undefined> {
  return new Promise((resolve) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', () => resolve(undefined));
    child.stdin.on('error', () => undefined); // see gitRun: the exit code decides
    child.on('close', (code) => {
      if (code !== 0) return resolve(undefined);
      const buf = Buffer.concat(chunks);
      const out: Array<string | undefined> = [];
      let pos = 0;
      for (let i = 0; i < specs.length; i++) {
        const nl = buf.indexOf(10, pos);
        if (nl < 0) return resolve(undefined);
        const header = buf.subarray(pos, nl).toString('utf8');
        pos = nl + 1;
        const m = / blob (\d+)$/.exec(header);
        if (!m) {
          out.push(undefined); // "<spec> missing"
          continue;
        }
        const size = Number(m[1]);
        out.push(buf.subarray(pos, pos + size).toString('utf8'));
        pos += size + 1; // content is followed by a newline
      }
      resolve(out);
    });
    child.stdin.end(specs.map((s) => `${s}\n`).join(''));
  });
}

/** Removes the environment's deployed tag, e.g. after deploying uncommitted changes. */
export async function untagDeployed(cwd: string, environment: string): Promise<boolean> {
  return (await git(cwd, ['tag', '-d', deployedTag(environment)])) !== undefined;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs git with optional stdin and environment; never throws. */
function gitRun(cwd: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    // No stdin unless there is input: git may exit before reading it, and writing to its
    // closed stdin then fails with EPIPE (seen on CI).
    const child = spawn('git', args, { cwd, env: { ...process.env, ...options.env }, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => resolve({ code: -1, stdout: '', stderr: e.message }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    if (child.stdin) {
      // A git that exits early closes the pipe: its exit code tells what happened, not EPIPE.
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input);
    }
  });
}

/**
 * A file at a git ref, its path relative to `cwd`. `ref: 'missing'` when the
 * ref names no commit in this clone; `'ambiguous'` when it names more than one
 * ref (a tag `origin/main` and the remote-tracking branch: git silently takes
 * the tag); no `text` when the commit has no such file.
 */
export async function fileAtRef(cwd: string, ref: string, path: string): Promise<{ ref: 'ok' | 'missing' | 'ambiguous'; text?: string }> {
  if (ref.startsWith('-')) return { ref: 'missing' };
  const commit = await gitRun(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (commit.code !== 0) return { ref: 'missing' };
  // The places git looks for a short name, in its order (git help revisions).
  const refs = new Set((await gitRun(cwd, ['for-each-ref', '--format=%(refname)'])).stdout.split('\n'));
  const candidates = [ref, `refs/${ref}`, `refs/tags/${ref}`, `refs/heads/${ref}`, `refs/remotes/${ref}`, `refs/remotes/${ref}/HEAD`];
  if (candidates.filter((c) => refs.has(c)).length > 1) return { ref: 'ambiguous' };
  const file = await gitRun(cwd, ['show', `${commit.stdout.trim()}:./${path}`]);
  return file.code === 0 ? { ref: 'ok', text: file.stdout } : { ref: 'ok' };
}

/** Whether git can make commits here (user.name and user.email are set). */
export async function canCommit(cwd: string): Promise<boolean> {
  return (await gitRun(cwd, ['var', 'GIT_COMMITTER_IDENT'])).code === 0 && (await gitRun(cwd, ['var', 'GIT_AUTHOR_IDENT'])).code === 0;
}

export async function isAncestor(cwd: string, ancestor: string, of: string): Promise<boolean> {
  return (await gitRun(cwd, ['merge-base', '--is-ancestor', ancestor, of])).code === 0;
}

/** Whether the two commits have a common ancestor in the history this clone has. */
export async function haveMergeBase(cwd: string, a: string, b: string): Promise<boolean> {
  return (await gitRun(cwd, ['merge-base', a, b])).code === 0;
}

/** A clone with cut-off history (`git clone --depth`): ancestry questions cannot be answered for sure. */
export async function isShallow(cwd: string): Promise<boolean> {
  return (await gitRun(cwd, ['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true';
}

/** The author of a commit; the committer stays whoever runs cgy. `at`: Unix seconds. */
export interface CommitAuthor {
  name: string;
  email: string;
  at?: number;
}

/**
 * Makes a commit on top of `parent` whose tree is the parent's, with the
 * files under `folders` (relative to `cwd`) replaced by `files`. `.gitkeep`
 * files of the parent stay. Nothing in the working tree or the real index is
 * touched. Returns the commit, or undefined when the tree would not change.
 */
export async function commitOnTop(cwd: string, parent: string, folders: string[], files: Map<string, string>, message: string, author?: CommitAuthor): Promise<{ commit: string } | undefined> {
  const prefix = (await gitRun(cwd, ['rev-parse', '--show-prefix'])).stdout.trim();
  const gitDir = (await gitRun(cwd, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  const env: Record<string, string> = { GIT_INDEX_FILE: `${gitDir}/cgy-pull-index-${process.pid}` };
  if (author) {
    env.GIT_AUTHOR_NAME = author.name;
    env.GIT_AUTHOR_EMAIL = author.email;
    if (author.at) env.GIT_AUTHOR_DATE = `@${author.at} +0000`;
  }
  const must = async (args: string[], input?: string): Promise<string> => {
    const r = await gitRun(cwd, args, { env, input });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  try {
    await must(['read-tree', parent]);
    const listed = (await must(['ls-files', '-z', '--', ...folders])).split('\0').filter(Boolean);
    const remove = listed.filter((p) => !p.endsWith('.gitkeep'));
    // ls-files and update-index --stdin both use paths relative to cwd; --index-info below wants them from the repository root.
    if (remove.length > 0) await must(['update-index', '--force-remove', '-z', '--stdin'], remove.map((p) => `${p}\0`).join(''));
    const entries: string[] = [];
    for (const [path, text] of files) {
      const sha = (await must(['hash-object', '-w', '--stdin'], text)).trim();
      entries.push(`100644 ${sha}\t${prefix}${path}\0`);
    }
    if (entries.length > 0) await must(['update-index', '--add', '-z', '--index-info'], entries.join(''));
    const tree = (await must(['write-tree'])).trim();
    const parentTree = (await must(['rev-parse', `${parent}^{tree}`])).trim();
    if (tree === parentTree) return undefined;
    const commit = (await must(['commit-tree', tree, '-p', parent, '-F', '-'], message)).trim();
    return { commit };
  } finally {
    rmSync(env.GIT_INDEX_FILE as string, { force: true });
  }
}

export interface MergeOutcome {
  ok: boolean;
  /** Files with conflicts, relative to `cwd`. */
  conflicts: string[];
  /** git's message when the merge failed for another reason. */
  error?: string;
  /** The branch already had the changes: nothing was committed. */
  empty?: boolean;
}

/**
 * Merges `commit` into the current branch (fast-forward when possible). A
 * merge that would change nothing (the branch has those changes already) is
 * not committed: `empty`.
 */
export async function mergeCommit(cwd: string, commit: string, message: string): Promise<MergeOutcome> {
  const r = await gitRun(cwd, ['merge', '--no-commit', '-m', message, commit]);
  if (r.code !== 0) {
    const unmerged = await gitRun(cwd, ['diff', '--name-only', '--relative', '--diff-filter=U']);
    const conflicts = unmerged.stdout.split('\n').filter(Boolean);
    return { ok: false, conflicts, error: conflicts.length > 0 ? undefined : (r.stderr || r.stdout).trim() };
  }
  const merging = (await gitRun(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  if (!merging) return { ok: true, conflicts: [] }; // fast-forward, or already up to date
  if ((await gitRun(cwd, ['diff', '--cached', '--quiet', 'HEAD'])).code === 0) {
    await gitRun(cwd, ['merge', '--abort']);
    return { ok: true, conflicts: [], empty: true };
  }
  const c = await gitRun(cwd, ['commit', '--no-edit']);
  if (c.code !== 0) return { ok: false, conflicts: [], error: (c.stderr || c.stdout).trim() };
  return { ok: true, conflicts: [] };
}

/** Files under `folders` that differ between two commits (or a commit and the working tree), relative to `cwd`. */
export async function changedFiles(cwd: string, from: string, to: string | undefined, folders: string[]): Promise<{ added: string[]; changed: string[]; deleted: string[] }> {
  const args = ['diff', '--name-status', '--relative', '--no-renames', '-z', from, ...(to ? [to] : []), '--', ...folders];
  const parts = (await gitRun(cwd, args)).stdout.split('\0').filter(Boolean);
  const out = { added: [] as string[], changed: [] as string[], deleted: [] as string[] };
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [status, path] = [parts[i] ?? '', parts[i + 1] ?? ''];
    if (status.startsWith('A')) out.added.push(path);
    else if (status.startsWith('D')) out.deleted.push(path);
    else out.changed.push(path);
  }
  return out;
}

/**
 * Commits after `base` on the way to `head` (descendants of `base` only),
 * newest first, that touch `paths`; at most `limit`. Empty when `base` is not
 * in `head`'s history or cannot be read.
 */
export async function commitsSince(cwd: string, base: string, head: string, paths: string[], limit: number): Promise<string[]> {
  if (paths.length === 0) return [];
  // --full-history: a merge that resolved a conflict must not hide either side.
  const r = await gitRun(cwd, ['rev-list', '--ancestry-path', '--full-history', `--max-count=${limit}`, `${base}..${head}`, '--', ...paths]);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}
