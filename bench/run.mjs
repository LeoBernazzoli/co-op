#!/usr/bin/env node
/**
 * co-op benchmark: two agents, two overlapping features, one merge. (Or five: a scenario has as many agents as tasks.)
 *
 * Two coding agents build two overlapping features at the same time, each in
 * its own clone of the same repository and on its own branch, with no way of
 * knowing about each other. This script then merges both branches into `main`
 * and measures how the parallel work collided:
 *
 *   - textual conflicts (which files, how many conflict hunks);
 *   - whether the build and the tests still pass after the merge;
 *   - duplicated work (the same new component or exported symbol on both sides).
 *
 * Nothing is resolved: a conflicting merge is recorded and aborted.
 *
 * With --with-coop the same experiment runs with the co-op plugin loaded in
 * both sessions and a relay between them, to compare against the baseline.
 *
 * With --share-code on top of that, both checkouts also answer for their
 * unmerged code, so each agent can read the other's version and co-op tries
 * every edit against it.
 *
 * Usage: node bench/run.mjs [--runs N] [--dry-run] [--with-coop [--share-code]] [--help]
 * See bench/README.md for what the numbers mean.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = path.join(BENCH_DIR, 'tasks');
const FIXTURES_DIR = path.join(BENCH_DIR, 'fixtures');
export const RESULTS_DIR = path.join(BENCH_DIR, 'results');

/** The co-op checkout this benchmark lives in: its plugin and its relay are what --with-coop runs. */
const REPO_DIR = path.dirname(BENCH_DIR);
export const COOP_PLUGIN_DIR = path.join(REPO_DIR, 'plugin');
const COOP_PLUGIN_MANIFEST = path.join(COOP_PLUGIN_DIR, '.claude-plugin', 'plugin.json');
export const COOP_CLI = path.join(COOP_PLUGIN_DIR, 'dist', 'coop.mjs');
const COOP_SERVER = path.join(REPO_DIR, 'packages', 'server', 'dist', 'coop-server.cjs');

const REPORT_SCHEMA_VERSION = 1;
const DEFAULT_FIXTURES = 'textual-conflict';
/** The pair of tasks of the first reports, which carry no `scenario` field. */
export const DEFAULT_SCENARIO = 'toolbar';
const DEFAULT_SESSION_TIMEOUT_MIN = 45;
const CHECK_TIMEOUT_MS = 10 * 60_000;

export const DEVELOPERS = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ name: `feature-${id}`, clone: `dev-${id}`, author: `Dev ${id.toUpperCase()}`, email: `dev-${id}@example.invalid` }));
/** The developers of the scenario: two, or as many as it has tasks. Branches are merged into `main` in this order. */
let FEATURES = DEVELOPERS.slice(0, 2);

/**
 * What a headless session may do with nobody there to answer a prompt.
 *
 * `acceptEdits` lets the session create and edit files inside its working
 * directory, which is its own clone. A write anywhere else needs a permission
 * prompt, and in `-p` mode a prompt that nobody can answer is a denial. The
 * Bash rules add the project's own build and test commands and nothing more:
 * no installs, no git writes (the harness makes the commits).
 */
const PERMISSION_MODE = 'acceptEdits';

/**
 * The app the features are built on, and how to install, build and test it. A scenario that brings
 * its own says what differs in `bench/tasks/<name>/scenario.json`; see bench/README.md. Commands
 * are split at spaces, with no shell.
 */
const DEFAULT_APP = {
  /** Folder under bench/ that is copied into the repository. */
  dir: 'app',
  /** Script under bench/ that adds files to the copy: `node <script> <copy>`. Null: none. */
  generate: null,
  /** `npm ci` falls back on `npm install` and is skipped when nothing changed. Null: nothing to install. */
  install: 'npm ci',
  build: 'npm run build',
  test: 'npm test',
  /** What the harness runs in place of `test`, when `test` prints no counts. */
  countedTest: null,
  /** Which of TEST_COUNTS reads the test output. */
  counts: 'vitest',
  /** Prints the version of the toolchain: checked before anything is spent, and recorded. */
  version: null,
  allowedTools: [
    'Bash(npm run build)',
    'Bash(npm run build:*)',
    'Bash(npm test)',
    'Bash(npm test:*)',
    'Bash(npm run test)',
    'Bash(npm run test:*)',
    'Bash(npm run typecheck)',
    'Bash(npm run typecheck:*)',
    'Bash(npx tsc:*)',
    'Bash(npx vitest:*)',
  ],
};

/**
 * What a team pays when the two branches do not merge clean: a third session, the integrator,
 * finishes the merge. Its cost and time count, so that both sides are measured to the same
 * result, a merge that builds and passes its tests (#59).
 */
// The conflicts are listed because the session may run the build and the tests but not git.
const resolvePrompt = (conflicts, app) =>
  `The branches ${FEATURES.map((feature) => feature.name).join(' and ')} have been merged into main, in that order, and the merge is not finished. ${conflicts.length > 0 ? `These files conflict: ${conflicts.map((conflict) => `${conflict.path} (${conflict.type})`).join(', ')}.` : 'git merged it without a conflict, but it does not build or pass its tests.'} Finish the merge: resolve every conflict, keep what both branches do, and make \`${app.build}\` and \`${app.test}\` pass. You cannot run git, and need not: delete a file with \`rm\`, and leave staging and the commit as they are.`;

/** Added with --with-coop: the `coop` command the plugin's notes point to, and the plugin's skill. */
const COOP_ALLOWED_TOOLS = ['Bash(coop:*)', 'Skill'];

/**
 * The settings files the sessions read: the clone's own, never those of whoever runs the
 * benchmark. User settings carry an effort level, plugins, skills, permissions and
 * environment variables, and each of those changes what a session costs and does, so two
 * machines, or one machine before and after a change of settings, would measure different
 * things.
 */
const SETTING_SOURCES = 'project,local';

const HELP = `co-op benchmark: collisions between two agents working in parallel

Usage: node bench/run.mjs [options]

  --runs <n>          Repeat the whole experiment n times (default 1).
  --scenario <name>   The tasks the sessions get, one each, from bench/tasks/<name>/
                      (default "${DEFAULT_SCENARIO}"): toolbar, field-rename, module-split,
                      py-service, go-inventory or ts-monorepo, two tasks each, or
                      five-people, five-people-ts and five-people-go, five tasks each.
  --dry-run           Replace the Claude sessions with the canned patches
                      in bench/fixtures/, to test the pipeline for free. With
                      --scenario: on that scenario's app, with its fixture set.
  --fixtures <name>   Fixture set used by --dry-run (default: the scenario's name, or
                      "${DEFAULT_FIXTURES}" without --scenario).
  --model <name>      Model for the Claude sessions (default: your Claude Code default).
  --timeout-min <n>   Give up on a Claude session after n minutes (default ${DEFAULT_SESSION_TIMEOUT_MIN}).
  --stagger <s>       Start the other sessions s seconds after feature-a's (default 0:
                      together), as when one developer starts while the other is at work.
  --keep              Keep the temporary directory with the clones.
  --with-coop         Load the co-op plugin in every session, with a relay between
                      them. With --dry-run it only tests that plumbing.
  --share-code        With --with-coop: the checkouts share their unmerged code
                      (COOP_SHARE_CODE), so edits are tried against the others' versions.
  --help              Show this help.

Each real run starts a headless Claude Code session for each task and spends Claude usage.
`;

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

const liveChildren = new Set();

/**
 * Runs a command and resolves with its outcome. Never rejects: a failed spawn
 * (command not found, for example) resolves with `code: null` and `spawnError`.
 */
export function run(command, args, { cwd, env = process.env, input = '', timeoutMs } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer;

    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      liveChildren.delete(child);
      resolve({ code: null, signal: null, stdout, stderr, timedOut, durationMs: Date.now() - startedAt, ...outcome });
    };

    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    liveChildren.add(child);

    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) =>
      settle({ spawnError: error.code === 'ENOENT' ? `${command}: command not found` : error.message }),
    );
    child.on('close', (code, signal) => settle({ code, signal }));
    // The child may exit before it reads its input; that is not our failure.
    child.stdin.on('error', () => {});
    child.stdin.end(input);

    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }, timeoutMs);
    }
  });
}

// The harness's own git calls ignore the user's and the machine's git config,
// so commit signing, a custom conflict style or hooks cannot change the result.
const GIT_ENV = {
  ...process.env,
  // Not os.devNull: git for Windows cannot open \\.\nul, but reads /dev/null as its own empty file.
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

export async function git(cwd, args, { allowFailure = false } = {}) {
  const result = await run('git', args, { cwd, env: GIT_ENV });
  if (result.spawnError) throw new Error(result.spawnError);
  if (result.code !== 0 && !allowFailure) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`git ${args.join(' ')} failed with code ${result.code}:\n${detail}`);
  }
  return result;
}

const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const NPM_ENV = { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', npm_config_update_notifier: 'false' };

function npm(cwd, args) {
  return run(NPM, args, { cwd, env: NPM_ENV, timeoutMs: CHECK_TIMEOUT_MS });
}

/** One of an app's commands, as its scenario writes it. */
function appCommand(cwd, line) {
  const [command, ...args] = line.split(' ');
  return command === 'npm' ? npm(cwd, args) : run(command, args, { cwd, env: NPM_ENV, timeoutMs: CHECK_TIMEOUT_MS });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const log = (message) => process.stderr.write(`${message}\n`);

const stripAnsi = (text) => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');

function tail(text, lines) {
  const all = stripAnsi(text).trimEnd().split('\n');
  return all.slice(-lines).join('\n');
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** What is in two of the lists or more. */
const inSeveral = (lists) => {
  const all = lists.flatMap((list) => [...new Set(list)]);
  return [...new Set(all.filter((item, i) => all.indexOf(item) !== i))].sort();
};

function currentUser() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

/**
 * Replaces what identifies the machine in text the sessions produced: the temporary workspace
 * path, which differs on every run and machine, and the account name, which `ls -l` prints as
 * each file's owner and, on Linux, often as its group too.
 */
export async function makeScrubber(root, user = currentUser()) {
  const paths = [...new Set([await fs.realpath(root), root])];
  // Claude Code names its per-project folders after the path, with every other character turned into a dash.
  const targets = [...paths, ...paths.map((target) => target.replace(/[^A-Za-z0-9]/g, '-'))].sort((a, b) => b.length - a.length);
  const name = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A long listing's line: mode, link count, owner, group.
  const owner = name ? new RegExp(`([-bcdlps][-rwxsStT]{9}[@+.]?\\s+\\d+\\s+)${name}(\\s+)(${name}(?=\\s))?`, 'g') : null;
  return (text) => {
    const scrubbed = targets.reduce((result, target) => result.replaceAll(target, '<workspace>'), text);
    return owner ? scrubbed.replace(owner, (_, lead, gap, group) => `${lead}<user>${gap}${group ? '<user>' : ''}`) : scrubbed;
  };
}

/**
 * The prompts of a scenario, `bench/tasks/<name>/feature-a.md`, `feature-b.md` and, when more than two people
 * work at once, `feature-c.md` and so on, and the app they are about; see bench/README.md.
 */
export async function loadScenario(name, tasksDir = TASKS_DIR) {
  const available = async () =>
    (await fs.readdir(tasksDir, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    return { ok: false, reason: `"${name}" is not a scenario name. Available: ${(await available()).join(', ')}` };
  }
  const prompts = {};
  for (const [i, feature] of DEVELOPERS.entries()) {
    const prompt = await fs.readFile(path.join(tasksDir, name, `${feature.name}.md`), 'utf8').catch(() => null);
    if (prompt === null && i >= 2) break;
    if (!prompt?.trim()) {
      return { ok: false, reason: `Unknown scenario "${name}": no ${feature.name}.md in bench/tasks/${name}/. Available: ${(await available()).join(', ')}` };
    }
    prompts[feature.name] = prompt;
  }
  const own = await fs.readFile(path.join(tasksDir, name, 'scenario.json'), 'utf8').catch(() => '{}');
  return { ok: true, prompts, app: { ...DEFAULT_APP, ...JSON.parse(own) } };
}

async function pathExists(target) {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

const NOT_COPIED = new Set(['node_modules', 'dist', 'coverage', '__pycache__', '.DS_Store']);

async function setIdentity(repo, name, email) {
  await git(repo, ['config', 'user.name', name]);
  await git(repo, ['config', 'user.email', email]);
}

/** Turns a copy of the app into a git repository with one commit on `main`, and returns its tree hash. */
export async function createSeedRepo(seed, app) {
  await fs.cp(path.join(BENCH_DIR, app.dir), seed, {
    recursive: true,
    filter: (source) => !NOT_COPIED.has(path.basename(source)),
  });
  if (app.generate) {
    const result = await run(process.execPath, [path.join(BENCH_DIR, app.generate), seed]);
    if (result.code !== 0) throw new Error(`${app.generate} failed:\n${result.stderr}`);
  }
  await git(seed, ['init', '--quiet', '--initial-branch=main']);
  await setIdentity(seed, 'Bench', 'bench@example.invalid');
  await git(seed, ['add', '--all']);
  await git(seed, ['commit', '--quiet', '-m', 'Initial commit']);
  return (await git(seed, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
}

export async function cloneFor(origin, target, { name, email, branch }) {
  await git(path.dirname(target), ['clone', '--quiet', origin, target]);
  await setIdentity(target, name, email);
  if (branch) await git(target, ['checkout', '--quiet', '-b', branch]);
}

const installedDeps = new Map();

/** Installs dependencies unless this directory already has the ones its manifest and lockfile ask for. */
async function ensureDeps(dir, app) {
  if (app.install === null) return { ok: true, command: null, durationMs: 0 };
  if (app.install !== 'npm ci') {
    const result = await appCommand(dir, app.install);
    return { ok: result.code === 0, command: app.install, durationMs: result.durationMs, output: tail(result.spawnError ?? result.stdout + result.stderr, 40) };
  }
  const manifest = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
  const lockfile = await fs.readFile(path.join(dir, 'package-lock.json'), 'utf8').catch(() => '');
  const fingerprint = sha256(`${manifest}\0${lockfile}`);
  if (installedDeps.get(dir) === fingerprint) return { ok: true, command: null, durationMs: 0 };

  const flags = ['--no-audit', '--no-fund', '--prefer-offline'];
  let command = 'npm ci';
  let result = lockfile ? await npm(dir, ['ci', ...flags]) : { code: 1, stdout: '', stderr: 'no package-lock.json', durationMs: 0 };
  let durationMs = result.durationMs;
  if (result.code !== 0) {
    // A branch may have changed package.json without updating the lockfile.
    command = 'npm install';
    result = await npm(dir, ['install', ...flags]);
    durationMs += result.durationMs;
  }
  if (result.code !== 0) {
    return { ok: false, command, durationMs, output: tail(result.stdout + result.stderr, 40) };
  }
  installedDeps.set(dir, fingerprint);
  return { ok: true, command, durationMs };
}

// ---------------------------------------------------------------------------
// The two "developers": a Claude session, or a canned patch in dry-run mode
// ---------------------------------------------------------------------------

const HOST_SESSION_VAR = /^(?:CLAUDECODE$|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PREVIEW_)/;
const USER_CLAUDE_VARS = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
]);

/**
 * Environment for the `claude` processes. When the benchmark is itself started
 * from inside a Claude Code session, that session's own variables (its id, its
 * effort level, its host sockets) must not leak into the sessions under test:
 * they should behave as if started from a plain terminal.
 */
export function sessionEnv(base = process.env) {
  const env = { ...base };
  if (!env.CLAUDECODE) return env;
  for (const key of Object.keys(env)) {
    if (HOST_SESSION_VAR.test(key) && !USER_CLAUDE_VARS.has(key)) delete env[key];
  }
  return env;
}

function parseClaudeResult(stdout) {
  const candidates = [stdout.trim(), ...stdout.trim().split('\n').reverse()];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const result = Array.isArray(parsed) ? parsed.findLast((entry) => entry?.type === 'result') : parsed;
      if (result && typeof result === 'object') return result;
    } catch {
      // Not JSON: try the next candidate.
    }
  }
  return null;
}

/**
 * Runs one headless Claude Code session in `cwd` with the prompt on stdin.
 * Never `--bare`: that would skip hooks, and hooks are how co-op will take part.
 */
export async function runClaudeSession(cwd, prompt, { model, timeoutMs, coop, app = DEFAULT_APP } = {}) {
  const args = ['-p', '--output-format', 'json', '--permission-mode', PERMISSION_MODE, '--setting-sources', SETTING_SOURCES];
  if (model) args.push('--model', model);
  if (coop) args.push('--plugin-dir', COOP_PLUGIN_DIR);
  // Last, because the option takes a list and would swallow anything after it.
  args.push('--allowedTools', ...app.allowedTools, ...(coop ? COOP_ALLOWED_TOOLS : []));

  const env = { ...sessionEnv(), ...(coop?.env ?? {}) };
  const result = await run('claude', args, { cwd, env, input: prompt, timeoutMs });
  const parsed = parseClaudeResult(result.stdout);
  const session = {
    mode: 'claude',
    exitCode: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    ok: result.code === 0 && parsed?.is_error !== true,
    numTurns: parsed?.num_turns ?? null,
    costUsd: parsed?.total_cost_usd ?? null,
    models: parsed?.modelUsage ? Object.keys(parsed.modelUsage).sort() : [],
    usage: parsed?.usage
      ? {
          inputTokens: parsed.usage.input_tokens ?? null,
          outputTokens: parsed.usage.output_tokens ?? null,
          cacheReadInputTokens: parsed.usage.cache_read_input_tokens ?? null,
          cacheCreationInputTokens: parsed.usage.cache_creation_input_tokens ?? null,
        }
      : null,
    permissionDenials: (parsed?.permission_denials ?? []).map((denial) => {
      const target = denial.tool_input?.command ?? denial.tool_input?.file_path ?? null;
      return { tool: denial.tool_name ?? null, target: typeof target === 'string' ? target.slice(0, 200) : null };
    }),
    finalMessage: typeof parsed?.result === 'string' ? parsed.result.slice(0, 4000) : null,
  };
  if (!session.ok) {
    session.error =
      result.spawnError ??
      (result.timedOut ? 'timed out' : tail(result.stderr || result.stdout, 20) || `exit code ${result.code}`);
  }
  return session;
}

async function applyFixture(cwd, patchFile) {
  const startedAt = Date.now();
  const result = await git(cwd, ['apply', '--whitespace=nowarn', patchFile], { allowFailure: true });
  const session = { mode: 'fixture', exitCode: result.code, timedOut: false, durationMs: Date.now() - startedAt, ok: result.code === 0 };
  if (!session.ok) {
    session.error =
      `${path.relative(BENCH_DIR, patchFile)} does not apply to the app. ` +
      `Regenerate the fixtures (see bench/README.md).\n${result.stderr.trim()}`;
  }
  return session;
}

/** Commits whatever the session left in the working tree and publishes the branch to origin. */
export async function commitAndPush(clone, feature, subject) {
  await git(clone, ['add', '--all']);
  const staged = await git(clone, ['diff', '--cached', '--quiet'], { allowFailure: true });
  if (staged.code !== 0) await git(clone, ['commit', '--quiet', '-m', subject]);
  const unchanged = await git(clone, ['diff', '--quiet', 'origin/main', 'HEAD'], { allowFailure: true });
  await git(clone, ['push', '--quiet', 'origin', `HEAD:refs/heads/${feature.name}`]);
  return {
    commit: (await git(clone, ['rev-parse', 'HEAD'])).stdout.trim(),
    hasChanges: unchanged.code !== 0,
  };
}

// ---------------------------------------------------------------------------
// co-op: the relay, the plugin, and what its hooks did during a session
// ---------------------------------------------------------------------------

/** Checks that the plugin and the relay bundle are there, and reads the plugin build. Spends nothing. */
export async function preflightCoop() {
  if (!(await pathExists(COOP_SERVER))) {
    return {
      ok: false,
      reason: `--with-coop: ${path.relative(REPO_DIR, COOP_SERVER)} is missing. Build it with \`npm install && npm run build\` in ${REPO_DIR}.`,
    };
  }
  for (const file of [COOP_PLUGIN_MANIFEST, COOP_CLI]) {
    if (!(await pathExists(file))) {
      return { ok: false, reason: `--with-coop: ${path.relative(REPO_DIR, file)} is missing: the co-op plugin is incomplete.` };
    }
  }
  const version = await run(process.execPath, [COOP_CLI, '--version'], { timeoutMs: 15_000 });
  const pattern = /\b\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?/;
  const build =
    (version.code === 0 && version.stdout.match(pattern)?.[0]) ||
    (await fs.readFile(COOP_CLI, 'utf8')).match(/\b\d+\.\d+\.\d+\+[0-9a-f]{6,}\b/)?.[0] ||
    null;
  return { ok: true, build };
}

/** Starts a relay for one run on a free loopback port, with its database in the run's workspace. */
export async function startRelay(workspace) {
  const token = randomBytes(16).toString('hex');
  const child = spawn(
    process.execPath,
    [COOP_SERVER, '--port', '0', '--token', token, '--db', path.join(workspace, 'relay.db')],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  liveChildren.add(child);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  exited.then(() => liveChildren.delete(child));

  let output = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the co-op relay did not start within 15s:\n${output}`)), 15_000);
    const onData = (chunk) => {
      output += chunk;
      const port = /listening on ws:\/\/[^:\s]+:(\d+)/.exec(output)?.[1];
      if (port) {
        clearTimeout(timer);
        resolve(`ws://127.0.0.1:${port}`);
      }
    };
    child.stdout.setEncoding('utf8').on('data', onData);
    child.stderr.setEncoding('utf8').on('data', onData);
    child.once('error', (error) => reject(new Error(`could not start the co-op relay: ${error.message}`)));
    exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`the co-op relay exited with code ${code} before listening:\n${output}`));
    });
  }).catch(async (error) => {
    child.kill('SIGKILL');
    throw error;
  });

  return {
    url,
    token,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const killer = setTimeout(() => child.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(killer);
      }
    },
  };
}

/** The variables that make a checkout a co-op participant: which relay, which room secret, who, and where to trace. */
export function coopEnv(relay, feature, traceFile, shareCode) {
  // Said either way, so that a variable left in the caller's shell cannot change what is measured.
  return { COOP_SERVER: relay.url, COOP_TOKEN: relay.token, COOP_USER: feature.clone, COOP_TRACE: traceFile, COOP_SHARE_CODE: shareCode ? 'true' : 'false' };
}

const emptyCoopBlock = (user) => ({
  user,
  trace: null,
  hookCalls: 0,
  hookCallsByEvent: {},
  denials: [],
  denialsOverridden: 0,
  denialsRepeated: 0,
  notes: [],
  agentCommands: [],
  daemonStopped: null,
  strayFiles: [],
});

// The tools that change a file. The plugin also hears reads, searches and commands, which edit nothing.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// `coop` in command position: at the start, or after a separator, and not as part of a path or another word.
const COOP_COMMAND = /(?:^|[\s;&|(`])coop\s+[a-z]/;

/**
 * What co-op did in one session, from the plugin's hook trace. Each line is
 * `{ at, input, output, env }`: the hook input Claude Code sent, and what
 * co-op answered (null when it had nothing to say). One with `unanswered`, the
 * reason why co-op could not answer, is left out.
 */
export function summarizeCoopTrace(text, user, clone = '') {
  const block = emptyCoopBlock(user);
  const editsDone = [];
  const relative = (file) =>
    typeof file === 'string' && clone && file.startsWith(`${clone}/`) ? file.slice(clone.length + 1) : (file ?? null);
  for (const line of text.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.unanswered) continue;
    const input = entry?.input ?? {};
    const event = input.hook_event_name ?? 'unknown';
    const where = { at: entry.at ?? null, event, tool: input.tool_name ?? null, file: relative(input.tool_input?.file_path ?? input.tool_input?.notebook_path) };
    // The same tool with the same input: the change itself, not only its file.
    const change = JSON.stringify([input.tool_name ?? null, input.tool_input ?? null]);
    block.hookCalls += 1;
    block.hookCallsByEvent[event] = (block.hookCallsByEvent[event] ?? 0) + 1;

    const answer = entry.output?.hookSpecificOutput;
    if (answer?.permissionDecision === 'deny') {
      block.denials.push({ ...where, reason: answer.permissionDecisionReason ?? null, overridden: false, repeated: false, call: block.hookCalls, change });
    }
    // PostToolUse comes only after a tool call that succeeded.
    if (event === 'PostToolUse' && EDIT_TOOLS.has(input.tool_name) && where.file) editsDone.push({ file: where.file, call: block.hookCalls, change });
    if (typeof answer?.additionalContext === 'string' && answer.additionalContext !== '') {
      block.notes.push({ ...where, text: answer.additionalContext });
    }
    const command = input.tool_input?.command;
    if (event === 'PostToolUse' && input.tool_name === 'Bash' && typeof command === 'string' && COOP_COMMAND.test(command)) {
      block.agentCommands.push({ at: entry.at ?? null, command });
    }
  }
  // co-op denies an edit once and lets the retry through: did the agent go on to edit that file anyway
  // (overridden), and did it make the very change it was stopped on (repeated)?
  for (const denial of block.denials) {
    const later = editsDone.filter((edit) => edit.file === denial.file && edit.call > denial.call);
    denial.overridden = later.length > 0;
    denial.repeated = later.some((edit) => edit.change === denial.change);
    delete denial.call;
    delete denial.change;
  }
  block.denialsOverridden = block.denials.filter((denial) => denial.overridden).length;
  block.denialsRepeated = block.denials.filter((denial) => denial.repeated).length;
  return block;
}

/**
 * Ends co-op's part of a session: stops the checkout's daemon, then makes the
 * trace portable (no workspace or home paths) and reads it.
 */
async function finishCoopSession(clone, feature, env, traceFile, scrub) {
  const stop = await run(process.execPath, [COOP_CLI, 'stop'], { cwd: clone, env: { ...sessionEnv(), ...env }, timeoutMs: 30_000 });
  let block = emptyCoopBlock(feature.clone);
  const raw = await fs.readFile(traceFile, 'utf8').catch(() => null);
  if (raw !== null) {
    const text = scrub(raw).replaceAll(os.homedir(), '~');
    await fs.writeFile(traceFile, text);
    block = summarizeCoopTrace(text, feature.clone, `<workspace>/${feature.clone}`);
    block.trace = path.relative(BENCH_DIR, traceFile);
  }
  block.daemonStopped = stop.code === 0;
  // co-op keeps its state under .git/coop/: nothing of it may show up as a change to commit.
  const status = await git(clone, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  block.strayFiles = status.stdout
    .split('\0')
    .map((entry) => entry.slice(3))
    .filter((file) => /(?:^|\/)\.?coop(?:[./-]|$)/i.test(file));
  return block;
}

/** A `coop` command that answers in JSON, run in a clone. Null when it printed none. */
async function coopJson(clone, env, args) {
  const result = await run(process.execPath, [COOP_CLI, ...args], { cwd: clone, env: { ...sessionEnv(), ...env }, timeoutMs: 180_000 });
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/**
 * The merge as co-op documents it when one branch was built on the other's
 * unmerged work (`coop adopt`): the branch that was built on goes onto main
 * first, the other runs `coop restack` and is merged after it.
 *
 * It happens on refs of its own (`main-stacked`, `<branch>-restacked`), in a
 * clone of its own, so that the plain merge measured before it stays what any
 * two branches would get. Null when neither branch was built on the other.
 *
 * `features`: `{ name, user, dir, env }` for each branch, already committed and pushed.
 */
export async function measureRestack({ origin, workspace, features, artifactsDir, say = () => {} }) {
  const stacks = [];
  for (const feature of features) stacks.push(await coopJson(feature.dir, feature.env, ['stack', '--json']));
  const stop = () => Promise.all(features.map((feature) => run(process.execPath, [COOP_CLI, 'stop'], { cwd: feature.dir, env: { ...sessionEnv(), ...feature.env }, timeoutMs: 30_000 })));
  try {
    const at = stacks.findIndex((stack) => stack?.builtOn);
    if (at < 0) return null;
    const dependent = features[at];
    const builtOn = stacks[at].builtOn;
    const owner = features.find((feature) => feature.user === builtOn.user && feature !== dependent);
    const block = {
      builtOn: { branch: dependent.name, on: owner?.name ?? builtOn.user, files: builtOn.files.map((file) => file.path).sort() },
      order: owner ? [owner.name, dependent.name] : [],
      restack: null,
      merge: null,
    };
    if (!owner) return block;
    say(`${dependent.name} was built on ${owner.name}'s unmerged version of ${block.builtOn.files.length} file(s): merging ${owner.name} first, then coop restack`);

    const integration = path.join(workspace, 'integration-restack');
    await cloneFor(origin, integration, { name: 'Integrator', email: 'integrator@example.invalid' });
    // The first branch onto main cannot conflict: main has not moved since both left it.
    await git(integration, ['merge', '--no-ff', '--no-edit', `origin/${owner.name}`]);
    await git(integration, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main-stacked']);

    await git(dependent.dir, ['fetch', '--quiet', 'origin']);
    const result = await coopJson(dependent.dir, dependent.env, ['restack', '--onto', 'origin/main-stacked', '--json']);
    block.restack = result
      ? { ok: result.ok === true, status: result.status, error: result.error ?? null, files: result.files ?? [], conflicts: result.conflicts ?? [] }
      : { ok: false, status: 'failed', error: 'coop restack gave no answer', files: [], conflicts: [] };

    // Restacked or not, the branch is then merged as it is: what a pull request would do.
    let ref = `origin/${dependent.name}`;
    if (block.restack.ok) {
      await git(dependent.dir, ['push', '--quiet', 'origin', `HEAD:refs/heads/${dependent.name}-restacked`]);
      await git(integration, ['fetch', '--quiet', 'origin']);
      ref = `origin/${dependent.name}-restacked`;
    }
    const merged = await git(integration, ['merge', '--no-ff', '--no-edit', ref], { allowFailure: true });
    let conflicts = [];
    if (merged.code !== 0) {
      conflicts = await collectConflicts(integration, `main+${owner.name}`, dependent.name);
      if (conflicts.length === 0) throw new Error(`git merge of ${ref} failed without conflicts:\n${(merged.stderr || merged.stdout).trim()}`);
      const conflictDiff = await git(integration, ['diff'], { allowFailure: true });
      await fs.writeFile(path.join(artifactsDir, `merge-conflicts-restack-${dependent.name}.diff`), conflictDiff.stdout);
      await git(integration, ['merge', '--abort']);
    }
    block.merge = {
      order: block.order,
      clean: merged.code === 0,
      conflictFiles: conflicts.length,
      conflictHunks: conflicts.reduce((sum, conflict) => sum + conflict.hunks, 0),
      conflicts,
    };
    block.integration = integration;
    return block;
  } finally {
    // The questions above started each clone's daemon again.
    await stop();
  }
}

/**
 * The same with more than two branches, as the guide's "More than two branches" says: those that were built on
 * go onto main first, and whoever shares work with another runs `coop restack` before their own merge. A branch
 * that conflicts is left out and the next one is tried, so that the block says how many of them are on main.
 *
 * `order`: names, to merge in another order than the one the branches ask for. `mend`: what whoever works in that
 * clone does about what the restack said, or about the files the merge conflicted in: true when it is worth another
 * try. A real run has nobody there. The step then says in `mended` what was wrong at first.
 */
export async function landTeam({ origin, workspace, features, artifactsDir, order, mend, say = () => {} }) {
  const ask = (feature, args) => coopJson(feature.dir, feature.env, args);
  const byUser = new Map(features.map((feature) => [feature.user, feature]));
  const below = new Map();
  const builtOn = [];
  const stacks = await Promise.all(features.map((feature) => ask(feature, ['stack', '--json'])));
  for (const [i, feature] of features.entries()) {
    const stack = stacks[i];
    const on = [stack?.builtOn, ...(stack?.also ?? [])].filter(Boolean);
    below.set(feature, on.map((item) => byUser.get(item.user)).filter(Boolean));
    if (on.length > 0) builtOn.push({ branch: feature.name, on: on.map((item) => byUser.get(item.user)?.name ?? item.user), files: [...new Set(on.flatMap((item) => item.files.map((file) => file.path)))].sort() });
  }
  const queue = new Set();
  const add = (feature) => {
    if (queue.has(feature)) return;
    for (const other of below.get(feature)) add(other);
    queue.add(feature);
  };
  // co-op refuses rings, so what a branch is built on always comes to an end.
  if (order) for (const name of order) queue.add(features.find((feature) => feature.name === name));
  else features.forEach(add);

  const integration = path.join(workspace, 'integration-team');
  await cloneFor(origin, integration, { name: 'Integrator', email: 'integrator@example.invalid' });
  const steps = [];
  for (const feature of queue) {
    const ref = `${feature.name}-team`;
    let restack = null;
    let merged;
    let conflicts;
    let mended = null;
    for (let again = true; again; ) {
      if (steps.length > 0) {
        await git(feature.dir, ['fetch', '--quiet', 'origin']);
        restack = (await ask(feature, ['restack', '--onto', 'origin/main-team', '--json'])) ?? { ok: false, status: 'failed', error: 'coop restack gave no answer' };
      }
      await git(feature.dir, ['push', '--quiet', '--force', 'origin', `HEAD:refs/heads/${ref}`]);
      await git(integration, ['fetch', '--quiet', 'origin']);
      merged = await git(integration, ['merge', '--no-ff', '--no-commit', `origin/${ref}`], { allowFailure: true });
      conflicts = [];
      if (merged.code !== 0) {
        conflicts = await collectConflicts(integration, 'main', feature.name);
        if (conflicts.length === 0) throw new Error(`git merge of ${ref} failed without conflicts:\n${(merged.stderr || merged.stdout).trim()}`);
        await fs.writeFile(path.join(artifactsDir, `merge-conflicts-team-${feature.name}.diff`), (await git(integration, ['diff'], { allowFailure: true })).stdout);
      }
      again = Boolean(await mend?.(feature, restack, conflicts));
      if (again) mended ??= { restack: restack?.status ?? null, conflicts: (restack?.conflicts?.length ? restack.conflicts : conflicts).map((conflict) => conflict.path), misfits: restack?.misfits ?? [] };
      if (again || conflicts.length > 0) await git(integration, ['merge', '--abort'], { allowFailure: true });
      else await git(integration, ['commit', '--quiet', '--no-edit'], { allowFailure: true });
    }
    await git(integration, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main-team']);
    const said = restack && { status: restack.status, error: restack.error ?? null, conflicts: restack.conflicts ?? [], misfits: restack.misfits ?? [] };
    steps.push({ branch: feature.name, restack: said, clean: merged.code === 0, conflicts, ...(mended ? { mended } : {}) });
    say(`${feature.name}: ${said ? `coop restack ${said.status}, ` : ''}merge ${merged.code === 0 ? 'clean' : `CONFLICT in ${conflicts.map((conflict) => conflict.path).join(', ')}`}`);
  }
  const conflicts = steps.flatMap((step) => step.conflicts);
  return {
    builtOn,
    steps,
    merge: {
      order: steps.map((step) => step.branch),
      clean: conflicts.length === 0,
      conflictFiles: conflicts.length,
      conflictHunks: conflicts.reduce((sum, conflict) => sum + conflict.hunks, 0),
      conflicts,
    },
    integration,
  };
}

// ---------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------

/** Files a branch changed relative to `main` at the start, with line counts. */
async function describeChanges(repo, base, ref) {
  const status = await git(repo, ['diff', '--name-status', '--no-renames', '-z', base, ref]);
  const tokens = status.stdout.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) files.push({ path: tokens[i + 1], status: tokens[i] });

  let insertions = 0;
  let deletions = 0;
  const numstat = await git(repo, ['diff', '--numstat', '--no-renames', base, ref]);
  for (const line of numstat.stdout.split('\n').filter(Boolean)) {
    const [added, removed] = line.split('\t');
    insertions += Number(added) || 0;
    deletions += Number(removed) || 0;
  }
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), insertions, deletions };
}

const UNMERGED = {
  DD: 'both deleted',
  AU: 'added by ours',
  UD: 'deleted by theirs',
  UA: 'added by theirs',
  DU: 'deleted by ours',
  AA: 'both added',
  UU: 'both modified',
};

/** Conflict hunks in a file left by a failed merge: one per `<<<<<<<` ... `>>>>>>>` block. */
export function parseConflictHunks(content) {
  const hunks = [];
  let current = null;
  let side = null;
  content.split('\n').forEach((line, index) => {
    if (/^<{7}(?: |$)/.test(line)) {
      current = { startLine: index + 1, oursLines: 0, theirsLines: 0 };
      side = 'ours';
    } else if (current && /^={7}$/.test(line)) {
      side = 'theirs';
    } else if (current && /^>{7}(?: |$)/.test(line)) {
      hunks.push(current);
      current = null;
      side = null;
    } else if (current && side === 'ours') {
      current.oursLines += 1;
    } else if (current && side === 'theirs') {
      current.theirsLines += 1;
    }
  });
  return hunks;
}

/** Reads the unmerged paths of a merge that stopped on conflicts. "ours" is `main`, "theirs" the branch being merged. */
async function collectConflicts(repo, oursName, theirsName) {
  const status = await git(repo, ['status', '--porcelain=v1', '-z']);
  const tokens = status.stdout.split('\0').filter(Boolean);
  const conflicts = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i].slice(0, 2);
    const file = tokens[i].slice(3);
    if (code.includes('R') || code.includes('C')) i += 1; // a rename entry carries its old path as an extra token
    const type = UNMERGED[code];
    if (!type) continue;
    const content = await fs.readFile(path.join(repo, file), 'utf8').catch(() => '');
    const hunks = parseConflictHunks(content);
    conflicts.push({
      path: file,
      type: type.replace('ours', oursName).replace('theirs', theirsName),
      hunks: hunks.length,
      conflictingLines: hunks.reduce((sum, hunk) => sum + hunk.oursLines + hunk.theirsLines, 0),
      hunkDetails: hunks,
    });
  }
  return conflicts.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Merges the branches into `main` one after the other, resolving nothing.
 * Stops at the first conflicting merge, records it and aborts it.
 */
export async function mergeInOrder(repo, artifactsDir) {
  await git(repo, ['checkout', '--quiet', 'main']);
  const steps = [];
  let merged = 'main';
  for (const feature of FEATURES) {
    const result = await git(repo, ['merge', '--no-ff', '--no-edit', `origin/${feature.name}`], { allowFailure: true });
    if (result.code === 0) {
      steps.push({ branch: feature.name, clean: true, conflicts: [] });
      merged = `${merged}+${feature.name}`;
      continue;
    }
    const conflicts = await collectConflicts(repo, merged, feature.name);
    if (conflicts.length === 0) {
      throw new Error(`git merge of ${feature.name} failed without conflicts:\n${(result.stderr || result.stdout).trim()}`);
    }
    const conflictDiff = await git(repo, ['diff'], { allowFailure: true });
    await fs.writeFile(path.join(artifactsDir, `merge-conflicts-${feature.name}.diff`), conflictDiff.stdout);
    await git(repo, ['merge', '--abort']);
    steps.push({ branch: feature.name, clean: false, conflicts });
    break;
  }
  const conflicts = steps.flatMap((step) => step.conflicts);
  return {
    order: FEATURES.map((feature) => feature.name),
    clean: steps.length === FEATURES.length && steps.every((step) => step.clean),
    conflictFiles: conflicts.length,
    conflictHunks: conflicts.reduce((sum, conflict) => sum + conflict.hunks, 0),
    steps,
  };
}

/** Redoes the merge that `mergeInOrder` stopped, leaves it as git left it, and lets a session finish it. */
async function resolveMerge(repo, merge, options, artifactsDir, scrub) {
  await git(repo, ['checkout', '--quiet', 'main']);
  const merged = new Set(merge.steps.filter((step) => step.clean).map((step) => step.branch));
  for (const feature of FEATURES.filter((feature) => !merged.has(feature.name))) {
    if ((await git(repo, ['merge', '--no-ff', '--no-edit', `origin/${feature.name}`], { allowFailure: true })).code !== 0) break;
  }
  const session = await runClaudeSession(repo, resolvePrompt(merge.steps.flatMap((step) => step.conflicts), options.app), { ...options, coop: null });
  for (const key of ['finalMessage', 'error']) if (typeof session[key] === 'string') session[key] = scrub(session[key]);
  for (const denial of session.permissionDenials) if (denial.target) denial.target = scrub(denial.target);
  return { ...session, check: await checkTree(repo, 'resolved', { app: options.app, artifactsDir, scrub }) };
}

export function parseVitestSummary(output) {
  const line = stripAnsi(output)
    .split('\n')
    .findLast((candidate) => /^\s*Tests\s+\d/.test(candidate) || /^\s*Tests\s+no tests/.test(candidate));
  if (!line) return null;
  const count = (label) => Number(line.match(new RegExp(`(\\d+) ${label}`))?.[1] ?? 0);
  return { passed: count('passed'), failed: count('failed'), total: Number(line.match(/\((\d+)\)/)?.[1] ?? 0) };
}

/** `python3 -m unittest`. A module that does not import counts as one failed test. */
export function parseUnittestSummary(output) {
  const total = output.match(/^Ran (\d+) tests? in /m)?.[1];
  if (total === undefined) return null;
  const verdict = output.match(/^(?:OK|FAILED)(?: \(.*\))?$/m)?.[0] ?? '';
  const count = (label) => Number(verdict.match(new RegExp(`[(,] ?${label}=(\\d+)`))?.[1] ?? 0);
  const failed = count('failures') + count('errors') + count('unexpected successes');
  return { passed: Number(total) - failed - count('skipped'), failed, total: Number(total) };
}

/** `go test -v`: top-level tests only. A package that does not compile runs none, so it adds nothing here. */
export function parseGoSummary(output) {
  const count = (verdict) => output.match(new RegExp(`^--- ${verdict}: `, 'gm'))?.length ?? 0;
  const [passed, failed, skipped] = ['PASS', 'FAIL', 'SKIP'].map(count);
  const total = passed + failed + skipped;
  return total === 0 ? null : { passed, failed, total };
}

const TEST_COUNTS = { vitest: parseVitestSummary, unittest: parseUnittestSummary, go: parseGoSummary };

/** Installs, builds and tests whatever is checked out in `dir`. */
export async function checkTree(dir, label, { app, artifactsDir, scrub }) {
  const install = await ensureDeps(dir, app);
  if (!install.ok) return { ok: false, install, build: null, test: null };

  const steps = {};
  for (const [name, command] of [['build', app.build], ['test', app.countedTest ?? app.test]]) {
    const result = await appCommand(dir, command);
    const output = scrub(stripAnsi(result.stdout + result.stderr));
    await fs.writeFile(path.join(artifactsDir, `${label}-${name}.log`), output);
    steps[name] = { ok: result.code === 0, exitCode: result.code, timedOut: result.timedOut, durationMs: result.durationMs };
    if (name === 'test') steps[name].tests = TEST_COUNTS[app.counts](output);
    if (result.code !== 0) steps[name].output = tail(output, 40);
  }
  return { ok: steps.build.ok && steps.test.ok, install: { ok: true, command: install.command }, ...steps };
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|go)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/|_test\.go$|(?:^|\/)(?:tests\/.*|test_[^/]*)\.py$/;
const JSX_FILE = /\.[jt]sx$/;

const EXPORT_DECLARATION =
  /^export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
const EXPORT_LIST = /^export\s+(?:type\s+)?\{([^}]*)\}/gm;
const COMPONENT_FUNCTION = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Z][\w$]*)/gm;
const COMPONENT_CONST =
  /^(?:export\s+)?const\s+([A-Z][\w$]*)\s*(?::[^=\n]+)?=\s*(?:\(|async\b|function\b|(?:React\.)?(?:memo|forwardRef|lazy)\b)/gm;
// Python: what is at the top level of a module and is not `_private`.
const PYTHON_DECLARATION = /^(?:async\s+)?(def|class)\s+([A-Za-z]\w*)/gm;
// Go: exported names, with the receiver's type in front of a method.
const GO_DECLARATION = /^(func|type|var|const)\s+(?:\(\s*(?:\w+\s+)?\*?(\w+)[^)]*\)\s*)?([A-Z]\w*)/gm;
const CONSTANT_CASE = /^[A-Z][A-Z0-9_]*$/;

/**
 * Names a source file exports, and the React components it declares at top level.
 * Python and Go have no components.
 * A text heuristic, not a parser: good enough to compare two branches.
 */
export function extractSymbols(source, file) {
  const exported = new Map();
  if (file.endsWith('.py')) {
    for (const [, kind, name] of source.matchAll(PYTHON_DECLARATION)) exported.set(name, kind);
    return { exported, components: new Set() };
  }
  if (file.endsWith('.go')) {
    for (const [, kind, receiver, name] of source.matchAll(GO_DECLARATION)) exported.set(receiver ? `${receiver}.${name}` : name, kind);
    return { exported, components: new Set() };
  }
  for (const match of source.matchAll(EXPORT_DECLARATION)) {
    exported.set(match[2], match[1].replace('*', ''));
  }
  for (const match of source.matchAll(EXPORT_LIST)) {
    for (const entry of match[1].split(',')) {
      const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim();
      if (name && name !== 'default') exported.set(name, 're-export');
    }
  }
  const components = new Set();
  if (JSX_FILE.test(file)) {
    for (const pattern of [COMPONENT_FUNCTION, COMPONENT_CONST]) {
      for (const match of source.matchAll(pattern)) {
        if (!CONSTANT_CASE.test(match[1]) || match[1].length === 1) components.add(match[1]);
      }
    }
  }
  return { exported, components };
}

/**
 * Every exported name and component in the non-test source files of a commit, with the files that declare it.
 * `seen` keeps what each file version declares: a branch shares nearly all of them with the base.
 */
async function listSymbols(repo, ref, seen) {
  const tree = await git(repo, ['ls-tree', '-r', '-z', ref]);
  const files = tree.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({ blob: entry.split(/\s/, 3)[2], file: entry.slice(entry.indexOf('\t') + 1) }))
    .filter(({ file }) => CODE_FILE.test(file) && !TEST_FILE.test(file) && !file.endsWith('.d.ts'));

  const exported = new Map();
  const components = new Map();
  const add = (map, name, file) => map.set(name, [...(map.get(name) ?? []), file]);
  for (const { blob, file } of files) {
    const key = `${blob} ${file}`;
    if (!seen.has(key)) seen.set(key, extractSymbols((await git(repo, ['cat-file', 'blob', blob])).stdout, file));
    const symbols = seen.get(key);
    for (const name of symbols.exported.keys()) add(exported, name, file);
    for (const name of symbols.components) add(components, name, file);
  }
  return { exported, components };
}

/**
 * Duplicated work: things that did not exist on `main` and that two branches or more
 * created under the same name, whether or not they landed in the same file.
 */
async function findDuplicates(repo, base, changes) {
  const seen = new Map();
  const baseSymbols = await listSymbols(repo, base, seen);
  const sides = [];
  for (const feature of FEATURES) {
    const symbols = await listSymbols(repo, `origin/${feature.name}`, seen);
    const fresh = (kind) => new Map([...symbols[kind]].filter(([name]) => !baseSymbols[kind].has(name)));
    sides.push({ exported: fresh('exported'), components: fresh('components') });
  }
  const describe = (kind) =>
    inSeveral(sides.map((side) => [...side[kind].keys()])).map((name) => {
      const files = Object.fromEntries(FEATURES.map((feature, i) => [feature.name, sides[i][kind].get(name)]).filter(([, where]) => where));
      return { name, files, samePath: inSeveral(Object.values(files)).length > 0 };
    });

  const symbols = describe('exported');
  const components = describe('components');
  return {
    files: inSeveral(changes.map((change) => change.files.filter((file) => file.status === 'A').map((file) => file.path))),
    symbols,
    components,
    names: [...new Set([...symbols, ...components].map((entry) => entry.name))].sort(),
    // Listed so a reader can spot the same thing built twice under different names.
    newComponents: Object.fromEntries(FEATURES.map((feature, i) => [feature.name, [...sides[i].components.keys()].sort()])),
    newExports: Object.fromEntries(FEATURES.map((feature, i) => [feature.name, [...sides[i].exported.keys()].sort()])),
  };
}

/** One word for how the run ended. See bench/README.md. */
function classify(run) {
  if (FEATURES.some((feature) => !run.sessions[feature.name].ok || !run.sessions[feature.name].hasChanges)) return 'invalid';
  if (!run.merge.clean) return 'textual-conflict';
  if (run.checks.merged.ok) return 'clean';
  const brokenAlone = FEATURES.some((feature) => !run.checks[feature.name].ok);
  return brokenAlone ? 'broken-branch' : 'semantic-conflict';
}

/** The same question as `classify`, for the merge made the documented way after one branch was built on the other. */
function classifyRestacked(run) {
  if (!run.restack.merge.clean) return 'textual-conflict';
  if (run.checks.restacked?.ok) return 'clean';
  return FEATURES.some((feature) => !run.checks[feature.name].ok) ? 'broken-branch' : 'semantic-conflict';
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

async function runOnce(index, options, artifactsDir) {
  const startedAt = Date.now();
  const say = (message) => log(`[run ${index}/${options.runs}] ${message}`);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'coop-bench-'));
  await fs.mkdir(artifactsDir, { recursive: true });
  let keepRoot = options.keep;
  let relay = null;

  try {
    say(`workspace: ${root}`);
    const scrub = await makeScrubber(root);
    const seed = path.join(root, 'seed');
    const origin = path.join(root, 'origin.git');
    const appTree = await createSeedRepo(seed, options.app);
    await git(root, ['clone', '--quiet', '--bare', seed, origin]);
    // A push can start git's background maintenance in the repository it lands in. That packs the loose
    // objects and deletes them while the next step may be copying them, and the clone dies halfway.
    for (const [key, value] of [['gc.auto', '0'], ['maintenance.auto', 'false']]) await git(origin, ['config', key, value]);

    const clones = FEATURES.map((feature) => path.join(root, feature.clone));
    for (const [i, feature] of FEATURES.entries()) {
      await cloneFor(origin, clones[i], { name: feature.author, email: feature.email, branch: feature.name });
    }

    say('installing dependencies in the clones');
    const installs = await Promise.all(clones.map((clone) => ensureDeps(clone, options.app)));
    const failedInstall = installs.find((install) => !install.ok);
    if (failedInstall) throw new Error(`could not install dependencies:\n${failedInstall.output}`);

    const coopEnvs = [];
    const traceFiles = FEATURES.map((feature) => path.join(artifactsDir, `coop-trace-${feature.name}.jsonl`));
    if (options.withCoop) {
      relay = await startRelay(root);
      FEATURES.forEach((feature, i) => coopEnvs.push(coopEnv(relay, feature, traceFiles[i], options.shareCode)));
      say(`co-op relay listening on ${relay.url}, plugin ${options.coopBuild ?? 'unknown build'}${options.shareCode ? ', code sharing on' : ''}`);
      if (options.dryRun) say('dry run: no session loads the plugin, this only tests that the relay starts and stops');
    }

    say(options.dryRun ? `applying fixtures "${options.fixtures}"` : `running ${FEATURES.length} Claude sessions in parallel (this takes a while)`);
    const sessionList = await Promise.all(
      FEATURES.map(async (feature, i) => {
        if (i > 0 && options.stagger > 0) {
          say(`${feature.name}: starting ${options.stagger} s after ${FEATURES[0].name}`);
          await new Promise((resolve) => setTimeout(resolve, options.stagger * 1000));
        }
        const session = options.dryRun
          ? await applyFixture(clones[i], path.join(options.patchesDir, `${feature.name}.patch`))
          : await runClaudeSession(clones[i], options.prompts[feature.name], {
              ...options,
              coop: options.withCoop ? { env: coopEnvs[i] } : null,
            });
        say(`${feature.name}: ${session.ok ? 'finished' : `FAILED (${session.error?.split('\n')[0]})`} in ${formatDuration(session.durationMs)}`);
        return session;
      }),
    );
    if (options.dryRun) {
      const broken = sessionList.find((session) => !session.ok);
      if (broken) throw new Error(broken.error);
    }

    if (options.withCoop) {
      // Before the commits: the daemons go first, then the relay they talk to.
      for (const [i, feature] of FEATURES.entries()) {
        sessionList[i].coop = await finishCoopSession(clones[i], feature, coopEnvs[i], traceFiles[i], scrub);
        const { coop } = sessionList[i];
        if (!options.dryRun) {
          say(`${feature.name}: co-op answered ${coop.hookCalls} hook calls with ${coop.denials.length} denials (${coop.denialsOverridden} edited anyway, ${coop.denialsRepeated} with the same change) and ${coop.notes.length} notes`);
        }
        if (coop.strayFiles.length > 0) say(`WARNING ${feature.name}: co-op files in the working tree: ${coop.strayFiles.join(', ')}`);
      }
      await relay.stop();
      relay = null;
      say('co-op relay stopped');
    }

    const sessions = {};
    for (const [i, feature] of FEATURES.entries()) {
      const subject = options.prompts
        ? `${feature.name}: ${options.prompts[feature.name].split('\n')[0].slice(0, 60)}`
        : `${feature.name}: fixture set "${options.fixtures}"`;
      const session = sessionList[i];
      for (const key of ['finalMessage', 'error']) {
        if (typeof session[key] === 'string') session[key] = scrub(session[key]);
      }
      for (const denial of session.permissionDenials ?? []) {
        if (denial.target) denial.target = scrub(denial.target);
      }
      sessions[feature.name] = { branch: feature.name, ...session, ...(await commitAndPush(clones[i], feature, subject)) };
    }

    const integration = path.join(root, 'integration');
    await cloneFor(origin, integration, { name: 'Integrator', email: 'integrator@example.invalid' });
    const base = (await git(integration, ['rev-parse', 'origin/main'])).stdout.trim();

    const changes = [];
    for (const feature of FEATURES) {
      const change = await describeChanges(integration, base, `origin/${feature.name}`);
      changes.push(change);
      sessions[feature.name].changes = change;
      const patch = await git(integration, ['diff', '--binary', base, `origin/${feature.name}`]);
      await fs.writeFile(path.join(artifactsDir, `${feature.name}.patch`), patch.stdout);
    }
    const filesTouchedByBoth = inSeveral(changes.map((change) => change.files.map((file) => file.path)));

    say('merging the branches into main');
    const merge = await mergeInOrder(integration, artifactsDir);

    const checks = { merged: null };
    for (const feature of FEATURES) {
      say(`building and testing ${feature.name} alone`);
      await git(integration, ['checkout', '--quiet', '--detach', `origin/${feature.name}`]);
      checks[feature.name] = await checkTree(integration, feature.name, { app: options.app, artifactsDir, scrub });
    }
    if (merge.clean) {
      say('building and testing the merge');
      await git(integration, ['checkout', '--quiet', 'main']);
      checks.merged = await checkTree(integration, 'merged', { app: options.app, artifactsDir, scrub });
    }

    const duplicates = await findDuplicates(integration, base, changes);

    // With co-op, one branch may have been built on the other: then there is a documented way to merge them.
    let restack = null;
    if (options.withCoop && !options.dryRun) {
      const world = { origin, workspace: root, features: FEATURES.map((feature, i) => ({ name: feature.name, user: feature.clone, dir: clones[i], env: coopEnvs[i] })), artifactsDir, say };
      if (FEATURES.length === 2) restack = await measureRestack(world);
      else {
        try {
          restack = await landTeam(world);
        } finally {
          await Promise.all(world.features.map((feature) => run(process.execPath, [COOP_CLI, 'stop'], { cwd: feature.dir, env: { ...sessionEnv(), ...feature.env }, timeoutMs: 30_000 })));
        }
        // Nobody built on anybody: the plain merge is the documented one.
        if (restack.builtOn.length === 0) restack = null;
      }
      if (restack?.merge) {
        const stackedTree = restack.integration;
        delete restack.integration;
        if (restack.merge.clean) {
          say('building and testing the merge made with coop restack');
          checks.restacked = await checkTree(stackedTree, 'restacked', { app: options.app, artifactsDir, scrub });
        }
        const answers = restack.steps ? restack.steps.map((step) => step.restack).filter(Boolean) : [restack.restack];
        for (const side of [...answers, restack.merge]) {
          for (const conflict of side.conflicts ?? []) if (typeof conflict.path === 'string') conflict.path = scrub(conflict.path);
        }
        for (const answer of answers) if (answer.error) answer.error = scrub(answer.error);
      }
    }

    // shortcut: a restacked merge that is not clean gets no integrator (it already fails the clean-merge target); give it one if such runs start to count for cost.
    // shortcut: with more than two branches there is no integrator either: it would have to finish one merge after another; add that when the cost of a five-people baseline is wanted.
    let resolution = null;
    const valid = FEATURES.every((feature) => sessions[feature.name].ok && sessions[feature.name].hasChanges);
    if (!options.dryRun && FEATURES.length === 2 && valid && !restack?.merge && !(merge.clean && checks.merged?.ok)) {
      say('the merge is not done: a third session finishes it');
      resolution = await resolveMerge(integration, merge, options, artifactsDir, scrub);
      say(`integrator: ${resolution.ok ? 'finished' : 'FAILED'} in ${formatDuration(resolution.durationMs)}, ${describeCheck(resolution.check)}`);
    }

    const result = {
      index,
      appTree,
      durationMs: 0,
      sessions,
      filesTouchedByBoth,
      merge,
      checks,
      duplicates,
      ...(restack ? { restack } : {}),
      ...(resolution ? { resolution } : {}),
    };
    result.outcome = classify(result);
    if (restack?.merge) result.restack.outcome = classifyRestacked(result);
    result.durationMs = Date.now() - startedAt;
    if (options.keep) result.workspace = root;
    return result;
  } catch (error) {
    keepRoot = true;
    log(`[run ${index}/${options.runs}] failed; workspace kept at ${root}`);
    throw error;
  } finally {
    installedDeps.clear();
    if (relay) await relay.stop();
    if (!keepRoot) await fs.rm(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function summarize(runs, withCoop) {
  const completed = runs.filter((run) => !run.error);
  const valid = completed.filter((run) => run.outcome !== 'invalid');
  const count = (predicate) => valid.filter(predicate).length;
  const rate = (n) => (valid.length === 0 ? null : Number((n / valid.length).toFixed(3)));
  const total = (pick) => completed.reduce((sum, run) => sum + pick(run), 0);

  const textual = count((run) => run.outcome === 'textual-conflict');
  const semantic = count((run) => run.outcome === 'semantic-conflict');
  const duplicated = count((run) => run.duplicates.names.length > 0);
  const sessionsOf = (run) => FEATURES.map((feature) => run.sessions[feature.name]);
  const costs = completed.flatMap((run) => sessionsOf(run).map((session) => session.costUsd));
  const coopTotal = (pick) => completed.reduce((sum, run) => sum + sessionsOf(run).reduce((n, session) => n + (session.coop ? pick(session.coop) : 0), 0), 0);

  return {
    runs: runs.length,
    validRuns: valid.length,
    outcomes: Object.fromEntries(
      ['clean', 'textual-conflict', 'semantic-conflict', 'broken-branch', 'invalid'].map((outcome) => [
        outcome,
        completed.filter((run) => run.outcome === outcome).length,
      ]),
    ),
    failedRuns: runs.length - completed.length,
    textualConflictRate: rate(textual),
    // A collision: the two branches cannot be merged as they are, or the merge breaks what worked on each branch.
    collisionRate: rate(textual + semantic),
    duplicatedWorkRate: rate(duplicated),
    conflictFiles: total((run) => run.merge.conflictFiles),
    conflictHunks: total((run) => run.merge.conflictHunks),
    duplicatedNames: total((run) => run.duplicates.names.length),
    // Runs where one branch was built on the other, and how the merge made the documented way came out.
    stackedRuns: count((run) => Boolean(run.restack?.merge)),
    stackedOutcomes: Object.fromEntries(
      ['clean', 'textual-conflict', 'semantic-conflict', 'broken-branch'].map((outcome) => [outcome, count((run) => run.restack?.outcome === outcome)]),
    ),
    mergedBuildFailures: count((run) => run.checks.merged && !run.checks.merged.build?.ok),
    mergedTestFailures: count((run) => run.checks.merged && !run.checks.merged.test?.ok),
    sessionCostUsd: costs.some((cost) => typeof cost === 'number')
      ? Number(costs.reduce((sum, cost) => sum + (cost ?? 0), 0).toFixed(4))
      : null,
    // What co-op did over all sessions. Null for a baseline.
    coop: withCoop
      ? {
          hookCalls: coopTotal((coop) => coop.hookCalls),
          denials: coopTotal((coop) => coop.denials.length),
          denialsOverridden: coopTotal((coop) => coop.denialsOverridden),
          denialsRepeated: coopTotal((coop) => coop.denialsRepeated ?? 0),
          notes: coopTotal((coop) => coop.notes.length),
          agentCommands: coopTotal((coop) => coop.agentCommands.length),
        }
      : null,
  };
}

function describeCheck(check) {
  if (!check) return 'not run';
  if (!check.install.ok) return `${check.install.command} FAILED`;
  const tests = check.test.tests ? ` (${check.test.tests.passed}/${check.test.tests.total} passed)` : '';
  return `build ${check.build.ok ? 'ok' : 'FAILED'}, tests ${check.test.ok ? 'ok' : 'FAILED'}${tests}`;
}

function printRun(run) {
  const out = (line) => process.stdout.write(`${line}\n`);
  if (run.error) {
    out(`run ${run.index}: ERROR  ${run.error.split('\n')[0]}`);
    return;
  }
  out(`run ${run.index}: ${run.outcome.toUpperCase()}`);
  for (const feature of FEATURES) {
    const session = run.sessions[feature.name];
    const extra = [
      formatDuration(session.durationMs),
      session.numTurns != null ? `${session.numTurns} turns` : null,
      session.costUsd != null ? `$${session.costUsd.toFixed(2)}` : null,
      session.permissionDenials?.length ? `${session.permissionDenials.length} denied tool calls` : null,
    ].filter(Boolean);
    const changes = session.changes;
    out(`  ${feature.name}: ${changes.files.length} files, +${changes.insertions} -${changes.deletions}  [${extra.join(', ')}]${session.ok ? '' : '  SESSION FAILED'}`);
    if (session.coop) {
      const { coop } = session;
      out(`    co-op: ${coop.hookCalls} hook calls, ${coop.denials.length} denials (${coop.denialsOverridden} edited anyway, ${coop.denialsRepeated} with the same change), ${coop.notes.length} notes, ${coop.agentCommands.length} coop commands run by the agent`);
    }
  }
  out(`  files touched by ${FEATURES.length === 2 ? 'both' : 'two or more'}: ${run.filesTouchedByBoth.length}${run.filesTouchedByBoth.length ? ` (${run.filesTouchedByBoth.join(', ')})` : ''}`);
  if (run.merge.clean) {
    out('  merge: clean');
  } else {
    out(`  merge: CONFLICT in ${run.merge.conflictFiles} files, ${run.merge.conflictHunks} hunks`);
    for (const conflict of run.merge.steps.flatMap((step) => step.conflicts)) {
      out(`    ${conflict.path}: ${conflict.type}, ${conflict.hunks} hunks, ${conflict.conflictingLines} lines`);
    }
  }
  for (const feature of FEATURES) out(`  ${feature.name} alone: ${describeCheck(run.checks[feature.name])}`);
  out(`  after merge: ${run.merge.clean ? describeCheck(run.checks.merged) : 'not testable, the merge conflicts'}`);
  if (run.restack?.steps) {
    const { builtOn, steps, merge } = run.restack;
    for (const { branch, on, files } of builtOn) out(`  built on: ${branch} on ${on.join(' and ')}'s unmerged work, ${files.length} file${files.length === 1 ? '' : 's'}`);
    for (const { branch, restack, clean, conflicts } of steps) {
      out(`  ${branch}: ${restack ? `coop restack: ${restack.status}; ` : ''}merge ${clean ? 'clean' : `CONFLICT in ${conflicts.map((conflict) => conflict.path).join(', ')}`}`);
      for (const { path: file, source } of restack?.misfits ?? []) out(`    does not fit: ${file} with ${source}`);
    }
    out(`  merged that way: ${steps.filter((step) => step.clean).length} clean merges of ${steps.length}; ${merge.clean ? describeCheck(run.checks.restacked) : 'not tested'}  => ${run.restack.outcome.toUpperCase()}`);
  } else if (run.restack) {
    const { builtOn, restack, merge } = run.restack;
    out(`  built on: ${builtOn.branch} on ${builtOn.on}'s unmerged version of ${builtOn.files.length} file${builtOn.files.length === 1 ? '' : 's'} (${builtOn.files.join(', ')})`);
    if (merge) {
      const how = restack.ok ? 'coop restack: done' : `coop restack: ${restack.status}${restack.error ? ` (${restack.error.split('\n')[0]})` : ''}`;
      out(`  ${merge.order[0]} first, then ${merge.order[1]}; ${how}`);
      if (merge.clean) out(`  merge that way: clean; ${describeCheck(run.checks.restacked)}  => ${run.restack.outcome.toUpperCase()}`);
      else {
        out(`  merge that way: CONFLICT in ${merge.conflictFiles} files, ${merge.conflictHunks} hunks`);
        for (const conflict of merge.conflicts) out(`    ${conflict.path}: ${conflict.type}, ${conflict.hunks} hunks, ${conflict.conflictingLines} lines`);
      }
    }
  }
  const duplicates = run.duplicates;
  out(`  duplicated work: ${duplicates.names.length ? duplicates.names.join(', ') : 'none'}${duplicates.files.length ? `  (same new file: ${duplicates.files.join(', ')})` : ''}`);
  const { resolution } = run;
  if (resolution) out(`  integrator: ${formatDuration(resolution.durationMs)}${resolution.costUsd != null ? `, $${resolution.costUsd.toFixed(2)}` : ''}; ${describeCheck(resolution.check)}${resolution.ok ? '' : '  SESSION FAILED'}`);
}

function printSummary(report, reportFile) {
  const out = (line) => process.stdout.write(`${line}\n`);
  const { summary } = report;
  const percent = (value) => (value == null ? 'n/a' : `${Math.round(value * 100)}%`);
  out('');
  const what = (report.withCoop ? `with co-op ${report.coop.build ?? ''}`.trim() + (report.coop.shareCode ? ', code sharing on' : '') : 'baseline without co-op') + `, scenario "${report.scenario}"` + (report.stagger ? `, ${report.stagger.feature} ${report.stagger.seconds} s later` : '');
  out(`co-op benchmark: ${report.mode === 'dry-run' ? `dry run with fixtures "${report.fixtures}"${report.withCoop ? ', co-op plumbing only' : ''}` : what}, ${summary.runs} run${summary.runs === 1 ? '' : 's'}`);
  report.runs.forEach(printRun);
  out('');
  out(`valid runs: ${summary.validRuns}/${summary.runs}`);
  out(`textual conflict rate: ${percent(summary.textualConflictRate)}   collision rate (textual or broken by the merge): ${percent(summary.collisionRate)}`);
  out(`duplicated work rate: ${percent(summary.duplicatedWorkRate)}   conflict files: ${summary.conflictFiles}, hunks: ${summary.conflictHunks}`);
  if (summary.stackedRuns > 0) {
    out(`one branch built on the other in ${summary.stackedRuns} run${summary.stackedRuns === 1 ? '' : 's'}; merged the documented way: ${Object.entries(summary.stackedOutcomes).filter(([, n]) => n > 0).map(([outcome, n]) => `${n} ${outcome}`).join(', ')}`);
  }
  if (summary.coop) out(`co-op: ${summary.coop.hookCalls} hook calls, ${summary.coop.denials} denials (${summary.coop.denialsOverridden} edited anyway, ${summary.coop.denialsRepeated ?? 0} with the same change), ${summary.coop.notes} notes, ${summary.coop.agentCommands} coop commands run by the agents`);
  if (summary.sessionCostUsd != null) out(`session cost reported by Claude Code: $${summary.sessionCostUsd.toFixed(2)}`);
  out(`report: ${path.relative(process.cwd(), reportFile)}`);
}

/** Compares a dry run with what its fixture set is known to produce. Returns the mismatches. */
function compareWithExpected(run, expected) {
  const conflicts = run.merge.steps.flatMap((step) => step.conflicts);
  const checkOf = (check) => (check ? { build: check.build?.ok ?? false, test: check.test?.ok ?? false } : null);
  const actual = {
    outcome: run.outcome,
    filesTouchedByBoth: run.filesTouchedByBoth,
    conflictFiles: conflicts.map((conflict) => conflict.path),
    duplicateFiles: run.duplicates.files,
    duplicateSymbols: run.duplicates.symbols.map((symbol) => symbol.name),
    duplicateComponents: run.duplicates.components.map((component) => component.name),
    checks: Object.fromEntries(Object.entries(run.checks).map(([name, check]) => [name, checkOf(check)])),
  };
  return Object.keys(expected)
    .filter((key) => key in actual && !isDeepStrictEqual(actual[key], expected[key]))
    .map((key) => `${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(actual[key])}`);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function usageError(message) {
  log(`${message}\n\n${HELP}`);
  process.exit(2);
}

function parseOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        runs: { type: 'string', default: '1' },
        scenario: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        fixtures: { type: 'string' },
        model: { type: 'string' },
        'timeout-min': { type: 'string', default: String(DEFAULT_SESSION_TIMEOUT_MIN) },
        stagger: { type: 'string', default: '0' },
        keep: { type: 'boolean', default: false },
        'with-coop': { type: 'boolean', default: false },
        'share-code': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    usageError(error.message);
  }
  const { values } = parsed;
  const runs = Number(values.runs);
  const timeoutMin = Number(values['timeout-min']);
  if (!Number.isInteger(runs) || runs < 1) usageError('--runs takes a positive integer');
  if (!(timeoutMin > 0)) usageError('--timeout-min takes a positive number');
  const stagger = Number(values.stagger);
  // Whole seconds: runs are compared only with runs started the same way, so the value is a key.
  if (!/^\d+$/.test(values.stagger) || stagger > 3600) usageError('--stagger takes a whole number of seconds, from 0 to 3600');
  if (values['share-code'] && !values['with-coop']) usageError('--share-code needs --with-coop');
  return {
    runs,
    scenario: values.scenario ?? (values['dry-run'] ? null : DEFAULT_SCENARIO),
    dryRun: values['dry-run'],
    fixtures: values.fixtures ?? values.scenario ?? DEFAULT_FIXTURES,
    model: values.model,
    timeoutMs: timeoutMin * 60_000,
    stagger,
    keep: values.keep,
    withCoop: values['with-coop'],
    shareCode: values['share-code'],
    help: values.help,
  };
}

/** Checks that the `claude` CLI exists and is signed in, without spending any usage. */
async function preflightClaude() {
  const version = await run('claude', ['--version'], { env: sessionEnv() });
  if (version.code !== 0) {
    return { ok: false, reason: 'The `claude` CLI is not on PATH. Install Claude Code, or use --dry-run.' };
  }
  const status = await run('claude', ['auth', 'status'], { env: sessionEnv() });
  try {
    if (JSON.parse(status.stdout).loggedIn === false) {
      return { ok: false, reason: 'The `claude` CLI is not signed in. Run `claude auth login`, or use --dry-run.' };
    }
  } catch {
    // An older CLI without `auth status`, or one authenticated by API key: let the session itself report a problem.
  }
  return { ok: true, version: version.stdout.trim() };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (Number(process.versions.node.split('.')[0]) < 22) usageError(`Node.js 22 or newer is required (this is ${process.version}).`);

  options.prompts = null;
  options.app = DEFAULT_APP;
  if (options.scenario) {
    const scenario = await loadScenario(options.scenario);
    if (!scenario.ok) usageError(scenario.reason);
    FEATURES = DEVELOPERS.slice(0, Object.keys(scenario.prompts).length);
    if (!options.dryRun) options.prompts = scenario.prompts;
    options.app = scenario.app;
  }

  let toolchain = null;
  if (options.app.version) {
    const version = await appCommand(BENCH_DIR, options.app.version);
    if (version.code !== 0) {
      log(`The scenario "${options.scenario}" needs \`${options.app.version}\` to work: ${version.spawnError ?? version.stderr.trim()}`);
      process.exitCode = 2;
      return;
    }
    toolchain = version.stdout.trim();
  }

  options.coopBuild = null;
  if (options.withCoop) {
    const coop = await preflightCoop();
    if (!coop.ok) {
      log(coop.reason);
      process.exitCode = 2;
      return;
    }
    options.coopBuild = coop.build;
  }

  let expected = null;
  let claudeVersion = null;
  if (options.dryRun) {
    const fixtureDir = path.join(FIXTURES_DIR, options.fixtures);
    if (!(await pathExists(fixtureDir))) {
      const available = (await fs.readdir(FIXTURES_DIR, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      usageError(`Unknown fixture set "${options.fixtures}". Available: ${available.join(', ')}`);
    }
    expected = JSON.parse(await fs.readFile(path.join(fixtureDir, 'expected.json'), 'utf8').catch(() => 'null'));
    // A set may point at the patches of a recorded run instead of holding a copy of them.
    options.patchesDir = path.join(fixtureDir, expected?.patches ?? '.');
  } else {
    const preflight = await preflightClaude();
    if (!preflight.ok) {
      log(preflight.reason);
      process.exitCode = 2;
      return;
    }
    claudeVersion = preflight.version;
  }

  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-') + (options.dryRun ? '.dry-run' : '');
  const reportFile = path.join(RESULTS_DIR, `${stamp}.json`);
  await fs.mkdir(RESULTS_DIR, { recursive: true });

  const runs = [];
  const mismatches = [];
  for (let index = 1; index <= options.runs; index += 1) {
    try {
      const result = await runOnce(index, options, path.join(RESULTS_DIR, stamp, `run-${index}`));
      runs.push(result);
      if (expected) mismatches.push(...compareWithExpected(result, expected).map((line) => `run ${index}: ${line}`));
    } catch (error) {
      log(error.stack ?? String(error));
      runs.push({ index, error: error.message });
    }
  }

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    mode: options.dryRun ? 'dry-run' : 'claude',
    withCoop: options.withCoop,
    coop: options.withCoop ? { build: options.coopBuild, plugin: path.relative(REPO_DIR, COOP_PLUGIN_DIR), shareCode: options.shareCode } : null,
    fixtures: options.dryRun ? options.fixtures : null,
    scenario: options.scenario,
    // Runs are compared only with runs whose second session started as late (bench/summarize.mjs).
    stagger: options.stagger > 0 ? { feature: FEATURES[1].name, seconds: options.stagger } : null,
    environment: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      git: (await git(BENCH_DIR, ['--version'])).stdout.trim().replace(/^git version /, ''),
      claude: claudeVersion,
      ...(toolchain ? { toolchain } : {}),
    },
    sessionConfig: options.dryRun
      ? null
      : {
          permissionMode: PERMISSION_MODE,
          settingSources: SETTING_SOURCES,
          allowedTools: [...options.app.allowedTools, ...(options.withCoop ? COOP_ALLOWED_TOOLS : [])],
          model: options.model ?? 'default',
          timeoutMin: options.timeoutMs / 60_000,
        },
    tasks: options.prompts
      ? Object.fromEntries(
          FEATURES.map((feature) => [
            feature.name,
            { file: `tasks/${options.scenario}/${feature.name}.md`, sha256: sha256(options.prompts[feature.name]) },
          ]),
        )
      : null,
    artifacts: `results/${stamp}/`,
    summary: summarize(runs, options.withCoop),
    runs,
  };
  await fs.writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  printSummary(report, reportFile);

  if (expected) {
    if (mismatches.length === 0) {
      process.stdout.write(`fixture check: OK, the pipeline measured what "${options.fixtures}" is known to produce\n`);
    } else {
      process.stdout.write(`fixture check: FAILED\n${mismatches.map((line) => `  ${line}`).join('\n')}\n`);
      process.exitCode = 1;
    }
  }
  if (runs.some((result) => result.error)) process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const child of liveChildren) child.kill('SIGTERM');
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(await fs.realpath(process.argv[1])).href) {
  await main();
}
