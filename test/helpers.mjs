// Shared plumbing for the end-to-end tests: a relay, an origin repository and
// clones of it, and a way to call the real hook binary as Claude Code would.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const COOP = join(ROOT, 'plugin', 'dist', 'coop.mjs');
export const SERVER = join(ROOT, 'packages', 'server', 'dist', 'coop-server.cjs');

// Whoever runs the tests can be an agent that co-op knows by a variable, or use co-op themselves: neither must reach what a test starts (#742).
// What one sets for the tests on purpose stays: a seed, a wait, a trace.
for (const name of Object.keys(process.env)) {
  if (/^(CLAUDE|CODEX|CURSOR|COPILOT|OPENCODE|ANTIGRAVITY|DROID|DEVIN|GROK|COOP_(?!\w+_MS$|RANDOM_SEED$|TRACE$|DEBUG$))/i.test(name)) delete process.env[name];
}
const { HOME, USERPROFILE, GIT_CONFIG_GLOBAL } = process.env;
process.env.GIT_CONFIG_GLOBAL ??= join(HOME ?? homedir(), '.gitconfig');
// A home folder without a .coop. Not a new one: on Windows a daemon works in it, and nobody could delete it until that has ended.
const NO_COOP = join(ROOT, 'test', 'fixtures');
process.env.HOME = process.env.USERPROFILE = NO_COOP;
/** What never starts co-op keeps its settings and its caches, unless a test has set a home folder itself. */
const homeOf = (command) => (process.env.HOME === NO_COOP && /^(git|go|np[mx]|python3)$/.test(command) ? { HOME, USERPROFILE, GIT_CONFIG_GLOBAL } : {});

// Apple's /usr/bin/git looks up the real git at every call, which takes three times as long as the call: the tests start the real one.
if (process.platform === 'darwin') process.env.PATH = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim() + delimiter + process.env.PATH;

/** Does `action` again, up to 100 times, while Windows says one of `codes`: another process, mostly a git, is on that file or folder. */
function insist(codes, pause, action) {
  for (let attempt = 1; ; attempt++) {
    try {
      return action();
    } catch (error) {
      if (attempt >= 100 || !codes.includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    }
  }
}

// Windows does not write over a file that a git has mapped into memory to read it (UNKNOWN), and here a daemon's git may be doing that
// at any moment. This is the writeFileSync that every test imports.
if (process.platform === 'win32') {
  const once = fs.writeFileSync;
  fs.writeFileSync = (...args) => insist(['UNKNOWN'], 20, () => once(...args));
  syncBuiltinESMExports();
}

export function run(command, args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...homeOf(command), ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {}); // a command that exits without reading its input: its exit code says so
    child.stdin.end(input ?? '');
  });
}

export async function git(cwd, ...args) {
  const result = await run('git', args, { cwd });
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

/** Set while `waitFor` asks again: when the board was last read after a scan of the working tree. */
const polling = new AsyncLocalStorage();
/** A scan is six or more git processes: a repeated question reads the board as it is, and scans again only this often. */
const SCAN_AGAIN_MS = 1000;

export async function waitFor(check, { timeoutMs = 20_000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  const scanned = new Map();
  for (;;) {
    const value = await polling.run(scanned, check);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** End `child` and wait until it is gone. One that a signal ended already has no exit code. */
export const endProcess = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });

/** Start the relay on a free port, or on `port`, with `env` added to its environment; with `tls: { cert, key }` (two PEM files) it speaks wss:// on `localhost`. */
export async function startRelay(dir, token, { tls, port: wanted = 0, env } = {}) {
  const extra = tls ? ['--tls-cert', tls.cert, '--tls-key', tls.key] : [];
  const child = spawn(process.execPath, [SERVER, '--port', String(wanted), '--token', token, '--db', join(dir, 'relay.db'), ...extra], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  let ended = false;
  child.on('close', () => (ended = true));
  const listening = () => {
    if (ended) throw new Error('the relay ended as it started');
    return /listening on wss?:\/\/[^:]+:(\d+)/.exec(output)?.[1];
  };
  const port = await waitFor(listening, { timeoutMs: 30_000, what: 'relay to start' }).catch((error) => {
    // Left running, it would keep the test file from ever ending.
    child.kill();
    throw new Error(`${error.message}: ${output}`);
  });
  return {
    // A certificate names a host: the one the test certificates name.
    url: tls ? `wss://localhost:${port}` : `ws://127.0.0.1:${port}`,
    port,
    output: () => output,
    child,
    stop: () => endProcess(child),
  };
}

/**
 * `git clone` with LF line ends whatever the machine's git says: git on Windows
 * checks files out with CRLF by default, and the tests compare texts. What co-op
 * does with CRLF checkouts has a test of its own. Without the maintenance process
 * that git otherwise starts after every commit, merge and fetch, and without
 * signatures: nobody has a key of these people.
 */
export const CLONE = ['clone', '--quiet', '-c', 'core.autocrlf=false', '-c', 'maintenance.auto=false', '-c', 'commit.gpgsign=false', '-c', 'core.excludesFile='];

/**
 * An origin with one commit on main, and one clone per name, each on its own
 * feature branch with its own git identity.
 */
export async function makeWorld(files, names) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-'));
  const origin = join(dir, 'origin.git');
  await git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin);

  // Committed in the origin itself, from a folder that then becomes a clone of it: a push is seven more processes.
  const seed = join(dir, 'seed');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, path)), { recursive: true });
    writeFileSync(join(seed, path), content);
  }
  const inOrigin = ['--git-dir', origin, '--work-tree', seed, '-c', 'core.autocrlf=false', '-c', 'maintenance.auto=false', '-c', 'commit.gpgsign=false', '-c', 'core.excludesFile='];
  await git(seed, ...inOrigin, 'add', '-A');
  await git(seed, ...inOrigin, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'commit', '--quiet', '-m', 'initial');
  removeTree(seed);
  rmSync(join(origin, 'index'));
  await git(dir, ...CLONE, origin, seed);

  const clones = {};
  for (const name of names) {
    const clone = join(dir, name);
    await git(dir, ...CLONE, '-c', `user.name=${name}`, '-c', `user.email=${name}@example.invalid`, origin, clone);
    await git(clone, 'checkout', '--quiet', '-b', `feat/${name}`);
    clones[name] = clone;
  }
  return { dir, clones, cleanup: () => removeTree(dir) };
}

/** Gives a checkout its id before co-op makes one at random: of two who wrote the same lines, the one with the lower id is told to build on the other (#910). */
export function giveId(clone, id) {
  mkdirSync(join(clone, '.git', 'coop'), { recursive: true });
  writeFileSync(join(clone, '.git', 'coop', 'client-id'), id);
}

/**
 * Remove a test's folder. On Windows a folder cannot be removed while a process
 * works in it, and rmSync does not retry that (EBUSY on a folder): a git that a
 * stopped daemon started may still be finishing.
 */
export function removeTree(dir) {
  insist(['EBUSY', 'EPERM', 'ENOTEMPTY'], 100, () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
}

/** A checkout's daemon, from its state file; null when none is running, or the file came with a copy of another checkout. */
function daemonState(clone) {
  try {
    const state = JSON.parse(readFileSync(join(clone, '.git', 'coop', 'daemon.json'), 'utf8'));
    return state.root === realpathSync.native(clone) ? state : null;
  } catch {
    return null;
  }
}

/** Ask a daemon what a `coop` command would, without starting a process for it; null when it does not answer. */
async function ask(state, method, path) {
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}${path}`, { method, headers: { 'x-coop-secret': state.secret }, signal: AbortSignal.timeout(20_000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** A developer's machine, as far as coop can tell: a clone plus the plugin's configuration. `plugin`: the coop.mjs it runs. */
export function developer(name, clone, relay, token, extraEnv = {}, plugin = COOP) {
  const env = { COOP_SERVER: relay.url, COOP_TOKEN: token, COOP_USER: name, COOP_TRIAL_WAIT_MS: '8000', COOP_FIRST_BOARD_MS: '8000', COOP_DAEMON_START_MS: '10000', COOP_REFUSAL_MS: '500', ...extraEnv };
  const coop = (...args) => run(process.execPath, [plugin, ...args], { cwd: clone, env });
  return {
    name,
    clone,
    /** Call the hook binary the way Claude Code does. Returns the raw stdout and its parsed JSON. */
    async hook(event, { session = `${name}-session`, tool, file, absoluteFile, toolInput, toolResponse, prompt, extra } = {}) {
      const path = absoluteFile ?? (file ? join(clone, file) : null);
      const input = {
        session_id: session,
        cwd: clone,
        hook_event_name: event,
        ...(tool ? { tool_name: tool, tool_input: { ...(path ? { file_path: path } : {}), ...toolInput } } : {}),
        ...(toolResponse !== undefined ? { tool_response: toolResponse } : {}),
        ...(prompt ? { prompt } : {}),
        ...extra,
      };
      const result = await run(process.execPath, [plugin, 'hook', event], { cwd: clone, env, input: JSON.stringify(input) });
      if (result.code !== 0) throw new Error(`hook exited ${result.code}: ${result.stderr}`);
      return { stdout: result.stdout, json: result.stdout ? JSON.parse(result.stdout) : null };
    },
    /** What `coop who --json` prints. The command itself runs only when no daemon answers, which it then starts. */
    async who() {
      const state = daemonState(clone);
      const scanned = polling.getStore();
      const scan = !(Date.now() - scanned?.get(clone) < SCAN_AGAIN_MS);
      const board = state && (await ask(state, ...(scan ? ['POST', '/rescan'] : ['GET', '/board'])));
      if (board) {
        if (scan) scanned?.set(clone, Date.now());
        return board;
      }
      const result = await coop('who', '--json');
      if (result.code !== 0) throw new Error(`who failed: ${result.stderr}`);
      return JSON.parse(result.stdout);
    },
    coop,
    /** Stop the checkout's daemon and wait until it is gone, so that its folder can be removed. */
    async stop() {
      const state = daemonState(clone);
      if (!state) return;
      await ask(state, 'POST', '/stop');
      await waitFor(() => !alive(state.pid), { timeoutMs: 10_000, what: `${name}'s daemon to exit` }).catch(() => {});
    },
  };
}
