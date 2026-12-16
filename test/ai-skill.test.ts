import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { Command } from 'commander';
import { parse } from 'yaml';
import { commands } from '../src/commands/index.js';
import { ExitCode } from '../src/errors.js';
import { AI_SKILL_NAME, AI_SKILL_PATHS, aiSkillFiles, aiSkillText } from '../src/project/ai-skill.js';
import { MANAGED_ROOTS } from '../src/project/files.js';
import { uncommittedPaths } from '../src/project/git.js';
import { RESOURCE_FOLDERS } from '../src/project/layout.js';
import { runCli } from './helpers.js';

const INIT = ['init', '--base-url', 'https://api-trial.cognigy.ai', '--project-ref', 'support'];
const GLOBAL = ['--env', '--json', '--yes', '--verbose', '--config', '--help', '--version'];
const TEXT = aiSkillText();

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), 'cgy-skill-'));
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}

/** Every command the CLI registers, by its path ("release", "add skill"), with its own long options. */
function registered(): Map<string, string[]> {
  const program = new Command().name('cgy');
  for (const register of commands) {
    register(program, () => {
      throw new Error('not run');
    });
  }
  const out = new Map<string, string[]>();
  const walk = (command: Command, path: string[]): void => {
    for (const sub of command.commands) {
      const here = [...path, sub.name()];
      out.set(here.join(' '), sub.options.map((o) => o.long).filter((l): l is string => Boolean(l)));
      walk(sub, here);
    }
  };
  walk(program, []);
  return out;
}

test('the skill is a valid Agent Skill: frontmatter, name as its folder, short enough', () => {
  const m = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(TEXT);
  assert.ok(m, 'frontmatter, then the body');
  const front = parse(m[1] as string) as { name: string; description: string };
  assert.deepEqual(Object.keys(front), ['name', 'description']);
  assert.equal(front.name, AI_SKILL_NAME);
  assert.match(front.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(front.description.length > 0 && front.description.length <= 1024, `description has ${front.description.length} characters`);
  assert.doesNotMatch(front.description, /[<>]/, 'clients show angle brackets escaped');
  assert.ok((m[2] as string).split('\n').length < 500, 'the specification recommends fewer than 500 lines');
  assert.ok(TEXT.endsWith('\n'));

  for (const path of AI_SKILL_PATHS) {
    assert.equal(basename(path), 'SKILL.md');
    assert.equal(basename(dirname(path)), front.name, 'the name must match the parent directory');
  }
  assert.deepEqual(aiSkillFiles(), Object.fromEntries(AI_SKILL_PATHS.map((p) => [p, TEXT])), 'one text, every path');
});

test('the skill is outside everything cgy pulls, plans and deploys', () => {
  for (const path of AI_SKILL_PATHS) {
    assert.ok(path.startsWith('.'), `${path} is in a dot-folder`);
    for (const root of [...MANAGED_ROOTS, ...RESOURCE_FOLDERS, 'cognigy.yaml']) {
      assert.ok(!path.startsWith(`${root}/`) && path !== root, `${path} is not in ${root}`);
    }
  }
});

test('the skill is one page and names only commands the CLI has', () => {
  const body = TEXT.slice(TEXT.indexOf('\n---\n\n') + 5);
  assert.ok(body.split('\n').length < 110, `the body has ${body.split('\n').length} lines: the workflow and the rules, --help has the rest`);
  const all = registered();
  // The registry itself: a command added to src/commands/index.ts shows up here.
  assert.ok(all.size >= 19, `walked ${all.size} commands`);
  const paths = [...all.keys()].sort((a, b) => b.length - a.length);
  const named = [...TEXT.matchAll(/(?:^|`)cgy ([a-z][a-z-]*(?: [a-z][a-z-]*)?)/gm)].map((m) => m[1] as string);
  const unknown = named.filter((n) => !paths.some((p) => new RegExp(`^${p}(?![a-z-])`).test(n)));
  assert.deepEqual(unknown, [], 'commands the CLI does not have');
  for (const command of ['pull', 'add', 'validate', 'plan', 'apply', 'test', 'release', 'rollback', 'knowledge copy']) {
    assert.ok(named.some((n) => n.startsWith(command)), `cgy ${command} is in the skill`);
  }
});

test('every option the skill names exists, on the command it is used with', () => {
  const all = registered();
  const known = new Set([...GLOBAL, ...[...all.values()].flat()]);
  // Options of git commands (`git merge --abort`) are not cgy's.
  const named = new Set([...TEXT.replace(/`git [^`\n]*`/g, '').matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]));
  assert.deepEqual([...named].filter((o) => !known.has(o)), [], 'options no command has');
  for (const safety of ['--discard-drift', '--allow-older', '--delete-endpoints', '--no-verify', '--force']) assert.ok(named.has(safety), `${safety} is in the rules`);

  // Command lines (code blocks and `inline`): each option belongs to that command.
  const paths = [...all.keys()].sort((a, b) => b.length - a.length);
  let checked = 0;
  for (const m of TEXT.matchAll(/(?:^|`)(cgy [a-z][^`\n#]*)/gm)) {
    const line = m[1] as string;
    const path = paths.find((p) => new RegExp(`^cgy ${p}(?![a-z-])`).test(line));
    if (!path) continue;
    const allowed = new Set([...GLOBAL, ...(all.get(path) as string[])]);
    for (const o of line.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) {
      assert.ok(allowed.has(o[0]), `cgy ${path} has no ${o[0]} (in: ${line.trim()})`);
      checked++;
    }
  }
  assert.ok(checked > 10, `checked ${checked} options on command lines`);
});

test('the skill lists exactly the exit codes of src/errors.ts', () => {
  const section = TEXT.slice(TEXT.indexOf('## Output and exit codes'));
  const listed = [...section.matchAll(/^\| (\d+) \|/gm)].map((m) => Number(m[1]));
  assert.deepEqual(listed, Object.values(ExitCode).sort((a, b) => a - b));
});

test('the skill shows every resource folder and keeps the safety rules', () => {
  for (const folder of [...RESOURCE_FOLDERS, ...MANAGED_ROOTS]) assert.ok(TEXT.includes(`\n${folder}/`), `${folder}/ is in the layout`);
  assert.match(TEXT, /Never read, print, copy or commit `\.env` files, API keys/);
  assert.match(TEXT, /Pass `--yes` only when the user asked/);
  // apply without --yes is no preview: with an empty plan it does not stop.
  assert.match(TEXT, /Never run one of them as a preview: the preview is `cgy plan/);
  // Matched by name (keyOf in src/project/loader.ts): a new name is a new resource.
  assert.match(TEXT, /Endpoints and knowledge stores are the exception[^\n]*deletes the old one/);
  assert.match(TEXT, /\| 0 \|[^\n]*`cgy plan` exits 0 also when it lists changes/);
  assert.match(TEXT, /Never run them against a protected environment \(`protected: true`[^\n]*even when the user asks/);
  assert.match(TEXT, /Never pass `--discard-drift`, `--allow-older`, `--delete-endpoints`/);
  assert.match(TEXT, /Pull before you edit/);
  assert.match(TEXT, /exit 3\), stop/);
  // validate does not check the variables of resource files (D3 in #66).
  assert.match(TEXT, /does not check the `CGY_CONNECTION_\*` and `CGY_ENDPOINT_\*` variables/);
  assert.doesNotMatch(TEXT, /no credentials/);
  // An AI client follows error hints: nothing may lead it to merge its own pull request.
  assert.match(TEXT, /Never merge a pull request: a reviewer does/);
  // Where the keys go is a reviewer's decision (cgy plan --trusted-ref in the pipelines).
  assert.match(TEXT, /Never change an environment's `baseUrl`, `apiKey`, `projectRef` or `protected`[^\n]*pipeline files/);
  assert.match(TEXT, /`config\.untrusted_connection`\), that is for a reviewer: do not work around it/);
  // Flow agents are not managed (README: "Flow agents are not supported").
  assert.match(TEXT, /Flow agents [^\n]*are not in the files: `cgy` does not pull, deploy or delete them/);
});

test('the loop ends with a commit and a pull request, and never deploys', () => {
  const loop = TEXT.slice(TEXT.indexOf('## The loop'), TEXT.indexOf('## Deploying'));
  assert.ok(loop.length > 0);
  assert.match(loop, /# commit, push and open a pull request: the pipeline deploys it\n```/);
  for (const command of ['apply', 'release', 'rollback', 'knowledge copy']) assert.doesNotMatch(loop, new RegExp(`cgy ${command}\\b[^\\n]*--yes`), command);
  assert.match(TEXT, /Your work ends with a commit and a pull request/);
  // A team's edits to its copy are not overwritten on the skill's own advice.
  assert.doesNotMatch(TEXT, /--ai-skill/);
});

test('the skill is safe to ship: no ids, no keys, no links but examples', () => {
  assert.doesNotMatch(TEXT, /[0-9a-f]{24}/, 'no project or resource ids');
  assert.doesNotMatch(TEXT, /github\.com|cognigy\.ai|atlassian|API_KEY=/i);
  for (const m of TEXT.matchAll(/https?:\/\/[^\s"`)]+/g)) assert.match(m[0], /^https:\/\/[a-z-]+\.example\.com(\/|$)/, m[0]);
});

test('init writes the skill for AI coding clients, outside the resource folders', async () => {
  const dir = tempProject();
  const r = await runCli(['--json', ...INIT], { cwd: dir });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).aiSkill, { written: ['.claude/skills/cgy/SKILL.md', '.agents/skills/cgy/SKILL.md'], kept: [] });
  for (const path of AI_SKILL_PATHS) assert.equal(readFileSync(join(dir, path), 'utf8'), TEXT);
  // Not a resource: skills/ still holds only its .gitkeep, and the project has no resources.
  assert.deepEqual(JSON.parse((await runCli(['--json', 'validate'], { cwd: dir })).stdout).resources, 0);

  const text = await runCli(INIT, { cwd: tempProject() });
  assert.match(text.stdout, /^Wrote the skill for AI coding clients \(commit it with the project\): \.claude\/skills\/cgy\/SKILL\.md, \.agents\/skills\/cgy\/SKILL\.md$/m);
});

test('init --no-ai-skill writes no skill', async () => {
  const dir = tempProject();
  const r = await runCli(['--json', ...INIT, '--no-ai-skill'], { cwd: dir });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal('aiSkill' in JSON.parse(r.stdout), false);
  assert.ok(!existsSync(join(dir, '.claude')) && !existsSync(join(dir, '.agents')));
  assert.ok(existsSync(join(dir, 'cognigy.yaml')));
});

test('an existing skill is kept unless --force; init --ai-skill writes only the skill in a project', async () => {
  const dir = tempProject();
  const mine = join(dir, '.claude/skills/cgy/SKILL.md');
  await runCli(INIT, { cwd: dir });
  writeFileSync(mine, 'mine');
  const config = readFileSync(join(dir, 'cognigy.yaml'), 'utf8');

  // In a project that has cognigy.yaml: only the skill, nothing else is touched.
  const again = await runCli(['--json', 'init', '--ai-skill'], { cwd: dir });
  assert.equal(again.exitCode, 0, again.stdout + again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { root: JSON.parse(again.stdout).root, aiSkill: { written: [], kept: AI_SKILL_PATHS }, warnings: [] });
  assert.equal(readFileSync(mine, 'utf8'), 'mine');
  const kept = await runCli(['init', '--ai-skill'], { cwd: dir });
  assert.match(kept.stdout, /^Kept the existing skill for AI coding clients \(--ai-skill --force overwrites it\): /);

  const forced = JSON.parse((await runCli(['--json', 'init', '--ai-skill', '--force'], { cwd: dir })).stdout);
  assert.deepEqual(forced.aiSkill, { written: AI_SKILL_PATHS, kept: [] });
  assert.equal(readFileSync(mine, 'utf8'), TEXT);
  assert.equal(readFileSync(join(dir, 'cognigy.yaml'), 'utf8'), config);

  // init --force over the project overwrites the skill too, like the pipeline files.
  writeFileSync(mine, 'mine');
  await runCli([...INIT, '--force'], { cwd: dir });
  assert.equal(readFileSync(mine, 'utf8'), TEXT);

  // With --ci: both; --ci alone stays the pipeline only.
  const both = JSON.parse((await runCli(['--json', 'init', '--ci', 'gitlab', '--ai-skill'], { cwd: dir })).stdout);
  assert.deepEqual([both.ci.written, both.aiSkill.kept], [['.gitlab-ci.yml'], AI_SKILL_PATHS]);
  assert.equal('aiSkill' in JSON.parse((await runCli(['--json', 'init', '--ci', 'gitlab'], { cwd: dir })).stdout), false);

  // Without cognigy.yaml, --ai-skill alone is an init that lacks its flags.
  const none = await runCli(['init', '--ai-skill'], { cwd: tempProject() });
  assert.equal(none.exitCode, 2);
  assert.match(none.stderr, /Missing --base-url and --project-ref/);
});

test('the skill is committed with the project and is no change to the resource folders', async () => {
  const dir = tempProject();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  // Whatever the machine's global gitignore says: only the project's own .gitignore counts here.
  git(dir, 'config', 'core.excludesFile', join(tmpdir(), 'cgy-no-such-excludes-file'));
  await runCli(INIT, { cwd: dir });
  // What pull and apply look at (the resource folders and cognigy.yaml) does not include the skill.
  const watched = await uncommittedPaths(dir, [...MANAGED_ROOTS, 'cognigy.yaml']);
  assert.deepEqual(watched.filter((p) => p.includes('SKILL.md')), []);
  assert.ok(watched.includes('cognigy.yaml'));

  // Not gitignored: one commit takes it along, and the working tree is clean afterwards.
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  assert.deepEqual(git(dir, 'ls-files', '.claude', '.agents').trim().split('\n'), ['.agents/skills/cgy/SKILL.md', '.claude/skills/cgy/SKILL.md']);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});
