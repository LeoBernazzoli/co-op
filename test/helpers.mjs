// Shared plumbing for the end-to-end tests: a relay, an origin repository and
// clones of it, and a way to call the real hook binary as Claude Code would.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const COOP = join(ROOT, 'plugin', 'dist', 'coop.mjs');
export const SERVER = join(ROOT, 'packages', 'server', 'dist', 'coop-server.cjs');

export function run(command, args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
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

export async function waitFor(check, { timeoutMs = 8000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Start the relay on a free port; with `tls: { cert, key }` (two PEM files) it speaks wss:// on `localhost`. */
export async function startRelay(dir, token, { tls } = {}) {
  const extra = tls ? ['--tls-cert', tls.cert, '--tls-key', tls.key] : [];
  const child = spawn(process.execPath, [SERVER, '--port', '0', '--token', token, '--db', join(dir, 'relay.db'), ...extra], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const port = await waitFor(() => /listening on wss?:\/\/[^:]+:(\d+)/.exec(output)?.[1], { what: `relay to start: ${output}` });
  return {
    // A certificate names a host: the one the test certificates name.
    url: tls ? `wss://localhost:${port}` : `ws://127.0.0.1:${port}`,
    port,
    output: () => output,
    child,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
}

/**
 * `git clone` with LF line ends whatever the machine's git says: git on Windows
 * checks files out with CRLF by default, and the tests compare texts. What co-op
 * does with CRLF checkouts has a test of its own.
 */
export const CLONE = ['clone', '--quiet', '-c', 'core.autocrlf=false'];

/**
 * An origin with one commit on main, and one clone per name, each on its own
 * feature branch with its own git identity.
 */
export async function makeWorld(files, names) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-'));
  const origin = join(dir, 'origin.git');
  await git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin);

  const seed = join(dir, 'seed');
  await git(dir, ...CLONE, origin, seed);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, path)), { recursive: true });
    writeFileSync(join(seed, path), content);
  }
  await git(seed, 'add', '-A');
  await git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'commit', '--quiet', '-m', 'initial');
  await git(seed, 'push', '--quiet', 'origin', 'HEAD:main');

  const clones = {};
  for (const name of names) {
    const clone = join(dir, name);
    await git(dir, ...CLONE, origin, clone);
    await git(clone, 'config', 'user.name', name);
    await git(clone, 'config', 'user.email', `${name}@example.invalid`);
    await git(clone, 'checkout', '--quiet', '-b', `feat/${name}`);
    clones[name] = clone;
  }
  return { dir, clones, cleanup: () => removeTree(dir) };
}

/**
 * Remove a test's folder. On Windows a folder cannot be removed while a process
 * works in it, and rmSync does not retry that (EBUSY on a folder): a git that a
 * stopped daemon started may still be finishing.
 */
export function removeTree(dir) {
  for (let attempt = 1; ; attempt++) {
    try {
      return rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      if (attempt >= 100 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** The pid of a checkout's daemon, from its state file; null when none is running. */
function daemonPid(clone) {
  try {
    return JSON.parse(readFileSync(join(clone, '.git', 'coop', 'daemon.json'), 'utf8')).pid ?? null;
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

/** A developer's machine, as far as coop can tell: a clone plus the plugin's configuration. */
export function developer(name, clone, relay, token, extraEnv = {}) {
  const env = { COOP_SERVER: relay.url, COOP_TOKEN: token, COOP_USER: name, COOP_TRIAL_WAIT_MS: '3500', COOP_REFUSAL_MS: '500', ...extraEnv };
  const coop = (...args) => run(process.execPath, [COOP, ...args], { cwd: clone, env });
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
      const result = await run(process.execPath, [COOP, 'hook', event], { cwd: clone, env, input: JSON.stringify(input) });
      if (result.code !== 0) throw new Error(`hook exited ${result.code}: ${result.stderr}`);
      return { stdout: result.stdout, json: result.stdout ? JSON.parse(result.stdout) : null };
    },
    async who() {
      const result = await coop('who', '--json');
      if (result.code !== 0) throw new Error(`who failed: ${result.stderr}`);
      return JSON.parse(result.stdout);
    },
    coop,
    /** Stop the checkout's daemon and wait until it is gone, so that its folder can be removed. */
    async stop() {
      const pid = daemonPid(clone);
      const result = await coop('stop');
      if (pid) await waitFor(() => !alive(pid), { timeoutMs: 10_000, what: `${name}'s daemon to exit` }).catch(() => {});
      return result;
    },
  };
}
