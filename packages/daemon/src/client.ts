/** Talking to the checkout's daemon from a short-lived process (a hook or a CLI command). */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { BUILD } from './config.ts';
import type { DaemonState } from './daemon.ts';
import { gitVersion, tooOldGit } from './git.ts';
import { lockPath, logPath, makeStateDir, placeOf, statePath, stoppedPath, type Repo } from './repo.ts';

const LOCK_GRACE_MS = 5_000;

export function isAlive(pid: number | undefined): boolean {
  try {
    return pid !== undefined && process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The process that starts as this checkout's daemon, or waits for a silent one to answer; null when there is none: the lock of one that serves is old, and that of one that was killed is nobody's. */
export function startingPid(repo: Repo): number | null {
  try {
    const pid = Date.now() - statSync(lockPath(repo)).mtimeMs < LOCK_GRACE_MS ? Number(readFileSync(lockPath(repo), 'utf8')) : null;
    return pid !== null && isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** The daemon serving this checkout; null when there is none, or the file came with a copy and names another checkout's. */
export function readState(repo: Repo): DaemonState | null {
  try {
    const state = JSON.parse(readFileSync(statePath(repo), 'utf8')) as DaemonState;
    if (state.root !== undefined && state.root !== placeOf(repo)) return null;
    return typeof state.port === 'number' && typeof state.secret === 'string' ? state : null;
  } catch {
    return null;
  }
}

/** Far above any answer of a daemon. */
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

/**
 * One JSON request to the daemon's loopback port. Rejects on any non-200 answer, and when the whole answer is not
 * here in `timeoutMs`: after a crash the port can be another program's, which may send a byte now and then.
 * Written over a socket: node:http can be told to send it, secret included, to a proxy, and takes
 * a quarter of a hook's time to load. HTTP/1.0, so that the answer comes whole and ends with the connection.
 */
export function request<T>(state: DaemonState, method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const socket = connect({ host: '127.0.0.1', port: state.port });
    const timer = setTimeout(() => socket.destroy(new Error('daemon timed out')), timeoutMs);
    socket.on('close', () => clearTimeout(timer));
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) socket.destroy(new Error('daemon answer too long'));
      else chunks.push(chunk);
    });
    socket.on('end', () => {
      const answer = Buffer.concat(chunks).toString('utf8');
      const status = /^HTTP\/1\.\d (\d+)/.exec(answer)?.[1];
      if (status !== '200') return reject(new Error(`daemon answered ${status ?? 'nothing: it was stopped or replaced meanwhile. What you asked may be done all the same: look (coop stack, coop status) before you run this again'}`));
      try {
        resolve(JSON.parse(answer.slice(answer.indexOf('\r\n\r\n'))) as T);
      } catch (error) {
        reject(error as Error);
      }
    });
    socket.on('error', reject);
    // Not end(): the daemon drops the answer it is still working on when this side closes first.
    socket.write(
      `${method} ${path} HTTP/1.0\r\nhost: 127.0.0.1:${state.port}\r\nx-coop-secret: ${state.secret}\r\n` +
        `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    );
  });
}

/**
 * What started a daemon, which says who may replace it: a session starting
 * (whose settings it runs with), another hook of a session (hooks carry the
 * session's environment, plugin options included), or a `coop` command (run from
 * a shell, without the plugin options).
 */
export type Origin = 'start' | 'hook' | 'command';
export const ORIGINS: readonly Origin[] = ['start', 'hook', 'command'];

interface Pong {
  ok: boolean;
  build: string;
  /** Digest of the settings the daemon runs with (see settingsDigest); null until it has read them. */
  settings?: string | null;
  origin?: Origin;
  /** What is said of the daemon's git when it is too old; known as soon as `settings` is. */
  oldGit?: string | null;
}

export interface Running {
  state: DaemonState;
  build: string;
  /** '' until the daemon has read its settings. */
  settings: string;
  origin: Origin;
  oldGit: boolean;
}

/** What only the daemon that has this secret can answer to `asked`. */
export const proofOf = (secret: string, asked: string): string => createHmac('sha256', secret).update(asked).digest('hex');

export async function ping(repo: Repo, timeoutMs: number): Promise<Running | null> {
  const state = readState(repo);
  if (!state) return null;
  // After a crash the port can be another program's: only the checkout's own daemon is told anything, or listened to.
  if (state.proves) {
    const asked = randomUUID();
    const proof = await request<string>({ ...state, secret: '' }, 'GET', `/proof?${asked}`, undefined, timeoutMs).catch(() => null);
    if (proof !== proofOf(state.secret, asked)) return null;
  }
  const pong = await request<Pong>(state, 'GET', '/ping', undefined, timeoutMs).catch(() => null);
  // A daemon too old to say what started it is treated as started by a session: nothing but a session replaces it.
  return pong?.ok ? { state, build: pong.build, settings: pong.settings ?? '', origin: ORIGINS.includes(pong.origin as Origin) ? (pong.origin as Origin) : 'start', oldGit: Boolean(pong.oldGit) } : null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `0.2.0+5c1d...` -> [0, 2, 0]; null for a build without a version. */
function versionOf(build: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(build);
  return match ? match.slice(1).map(Number) : null;
}

/**
 * Whether a daemon of `build` may serve a hook or a command of this build: its
 * own build, or a later version of the plugin, or the same version. Only a
 * session starting replaces a daemon of the same version or a later one;
 * otherwise a session still running the previous version and one running the
 * new one, in the same checkout, would take the daemon from each other at every
 * tool call.
 */
export function serves(build: string): boolean {
  if (build === BUILD) return true;
  const theirs = versionOf(build);
  const ours = versionOf(BUILD);
  if (!theirs || !ours) return false;
  for (let i = 0; i < 3; i++) if (theirs[i] !== ours[i]) return theirs[i]! > ours[i]!;
  return true;
}

function spawnDaemon(repo: Repo, script: string, origin: Origin): ChildProcess {
  makeStateDir(repo);
  rmSync(stoppedPath(repo), { force: true });
  const out = openSync(logPath(repo), 'a', 0o600);
  // node keeps 30 MB for what is soon thrown away, in each of ten worktrees' daemons too: a tenth of it is no slower here.
  const child = spawn(process.execPath, ['--max-semi-space-size=2', script, 'daemon', '--root', repo.root, '--origin', origin], {
    // Windows does not remove or rename a folder that a process works in.
    cwd: process.platform === 'win32' ? homedir() : repo.root,
    detached: true,
    // On Windows a detached process gets a console window of its own unless told otherwise.
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  closeSync(out);
  return child;
}

/** Replacements a caller may make while it waits for its daemon (see below). */
const MAX_RESPAWNS = 2;

/**
 * Find the checkout's daemon, starting it when needed. Returns null when it
 * cannot be reached in time: callers then do nothing, so a broken coop never
 * blocks the agent (fail open).
 *
 * `origin`: what this caller is. A session starting (`start`) gives `settings`,
 * its settingsDigest(): a daemon running with other settings is replaced, or
 * with a git too old for co-op when this session's is not. Any
 * hook replaces a daemon that a `coop` command started, since a shell lacks the
 * plugin options. A command never replaces a daemon of this version, nor one
 * that it `spares`: it then gets null.
 */
export async function ensureDaemon(
  repo: Repo,
  options: { start: boolean; timeoutMs: number; origin: Origin; settings?: string; spares?: (running: Running) => Promise<boolean> },
): Promise<DaemonState | null> {
  const starting = options.settings !== undefined;
  const before = readState(repo)?.pid;
  let running = await ping(repo, 300);
  // A daemon that has only just started has not read its settings yet: let it, before judging them.
  for (let wait = 0; starting && running?.build === BUILD && !running.settings && wait < 25; wait++) {
    await sleep(40);
    running = await ping(repo, 200);
  }
  /** This session's git, asked for once and only when a daemon has an old one. */
  let version: ReturnType<typeof gitVersion> | undefined;
  // Never for an older git: two sessions open here with two gits would take the daemon from each other at every start.
  const outdated = async (found: Running) => {
    const mine = starting && found.oldGit ? await (version ??= gitVersion(repo.root)) : null;
    return mine !== null && !tooOldGit(mine);
  };
  const fits = async (found: Running) =>
    (starting ? found.build === BUILD && found.settings === options.settings && !(await outdated(found)) : serves(found.build)) &&
    (options.origin === 'command' || found.origin !== 'command');
  if (running && (await fits(running))) return running.state;
  if (running && (await options.spares?.(running))) return null;
  if (!options.start) return running?.state ?? null;
  const script = process.argv[1];
  if (!script) return null;
  // A daemon left over from an older plugin version, started with other settings, or by a command: replace it.
  if (running) await request(running.state, 'POST', '/stop', undefined, 300).catch(() => null);
  // Many calls may come at once while it is silent: one process is enough to wait for it.
  let child = !running && startingPid(repo) !== null ? null : spawnDaemon(repo, script, options.origin);

  let respawns = 0;
  let spawnedAt = Date.now();
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    await sleep(40);
    // Our start took that mark away: `coop stop` came after it, and is why ours ends.
    if (child && existsSync(stoppedPath(repo))) return null;
    // One that ends with 0 left the checkout to another daemon, which may still be starting.
    const failed = Boolean(child?.exitCode);
    let found = await ping(repo, 200);
    if (found && found.state.pid === running?.state.pid) found = null;
    if (found && (await fits(found))) return found.state;
    if (found && (await options.spares?.(found))) return null;
    if (failed && !found) return null;
    if (!starting && !found) continue;
    // Between the stop above and the new daemon taking the checkout, a hook of another session open
    // here, or a `coop` command, can find no daemon and start one with its own settings, or an older one. That one is
    // replaced too, a bounded number of times. One started by another session starting at the same
    // moment is not, unless its git is too old: of two sessions that start together with different settings, one has to win.
    // One that was here before, and was only slow to answer the first ping, did not start with us.
    if (found?.origin === 'start' && found.build === BUILD && found.settings && found.state.pid !== before && !(await outdated(found))) return found.state;
    // While ours is alive it is only slow: a second one would stand behind it, and take the checkout when it is stopped.
    const coming = child?.exitCode === null && child.signalCode === null;
    const settled = found ? found.build !== BUILD || found.settings !== '' : !coming && Date.now() - spawnedAt > 1_000;
    if (!settled || respawns >= MAX_RESPAWNS) continue;
    if (found) await request(found.state, 'POST', '/stop', undefined, 300).catch(() => null);
    child = spawnDaemon(repo, script, options.origin);
    respawns++;
    spawnedAt = Date.now();
  }
  return null;
}
