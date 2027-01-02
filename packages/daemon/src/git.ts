import { execFile, type ExecFileException, type ExecFileOptions, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, statSync, statfsSync, utimesSync } from 'node:fs';
import { isIP } from 'node:net';
import { delimiter, join } from 'node:path';
import { LIMITS } from '@coop/protocol';
import { findRepo, type Repo } from './repo.ts';

/** The git that is run: the one on PATH, or the one behind Apple's launcher once `findGit` knows it. */
let program = 'git';

/**
 * On a Mac /usr/bin/git is a launcher that looks for the real git at every call, about 12 ms each: the daemon
 * asks it once. Any other git on PATH (Homebrew's, a wrapper) is left as it is.
 */
export async function findGit(): Promise<string> {
  const first = (process.env.PATH ?? '').split(delimiter).find((dir) => existsSync(join(dir, 'git')));
  if (process.platform !== 'darwin' || first !== '/usr/bin') return program;
  const dir = await new Promise<string>((resolve) => execFile('git', ['--exec-path'], { timeout: 15_000 }, (error, stdout) => resolve(error ? '' : stdout.trim())));
  if (dir && existsSync(join(dir, 'git'))) program = join(dir, 'git');
  return program;
}

/** How many git processes a daemon has at once: more is no faster, and takes the machine from the developer. */
export const MAX_GIT_AT_ONCE = 8;
let running = 0;
const waiting: (() => void)[] = [];

/** Every git co-op runs, a few at a time. `input` goes to its stdin. */
export function runGit(args: string[], options: ExecFileOptions, done: (error: ExecFileException | null, stdout: string, stderr: string) => void, input = ''): void {
  const start = () => {
    running++;
    startGit(args, options, (...result) => {
      running--;
      waiting.shift()?.();
      done(...result);
    }, input);
  };
  if (running < MAX_GIT_AT_ONCE) start();
  else waiting.push(start);
}

/** `work` on each of `items`, also those added meanwhile, `most` of them at a time. What comes of each, a failure too, is given in their order, as if one were done after the other. */
export async function* inTurn<T, R>(items: readonly T[], work: (item: T, i: number) => Promise<R>, most = MAX_GIT_AT_ONCE): AsyncGenerator<[T, R]> {
  const started: Promise<R>[] = [];
  for (const [i, item] of items.entries()) {
    for (let next = started.length; next < Math.min(items.length, i + most); next++) {
      const result = work(items[next] as T, next);
      // Whoever stops at an earlier one never looks at it: a failure that nobody handles would end the daemon.
      result.catch(() => {});
      started.push(result);
    }
    yield [item, await (started[i] as Promise<R>)];
  }
}

function startGit(args: string[], options: ExecFileOptions, done: (error: ExecFileException | null, stdout: string, stderr: string) => void, input = ''): void {
  const used = program;
  const child = execFile(used, args, { ...options, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
    // The real git was moved or removed, or is being replaced: back to the one on PATH, and look for it again.
    const missing = error?.syscall?.startsWith('spawn') === true;
    if (used !== 'git' && (missing || error?.signal === 'SIGKILL')) {
      if (program === used) {
        program = 'git';
        void findGit();
      }
      if (missing) return startGit(args, options, done, input);
    }
    // One that was ended gave no answer: the exit code taskkill leaves is 1, which to a merge means a conflict.
    if (error?.killed) error.code = undefined;
    done(error, stdout, stderr);
  });
  // Git for Windows' git.exe is a launcher: ended alone, by a time limit or a signal, it leaves the real git running (#330).
  if (process.platform === 'win32') {
    const kill = child.kill.bind(child);
    child.kill = (signal) => spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }).status === 0 || kill(signal);
  }
  // What a hook left running in the background holds git's output open: without a time limit nothing else ends the wait.
  if (options.timeout === 0) {
    child.once('exit', () => setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 1000));
  }
  // git may exit before it reads what is sent (a command that fails at once, or one that never reads
  // stdin): the write then fails with EPIPE. Its exit code already says what happened; unhandled, the
  // error would end the daemon. On Linux this happens even with nothing to send.
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
}

/**
 * `core.fsmonitor` can name a program, which git runs at every look at the working tree: co-op's git never does.
 * git's own monitor (`true`) stays on: without it a look at 100,000 files takes up to four times as long.
 * Asked once: a process works on one checkout.
 */
let monitor: Promise<string> | null = null;
const settings = async (root: string): Promise<string[]> => {
  monitor ??= new Promise((resolve) => runGit(['-C', root, 'config', '--type=bool', '--get', 'core.fsmonitor'], { timeout: 15_000 }, (error, stdout) => resolve(!error && stdout.trim() === 'true' ? 'true' : 'false')));
  // `git diff` otherwise writes the index anew, whatever GIT_OPTIONAL_LOCKS says, and the developer's commit finds it locked.
  // With context between hunks, what lies between two changes would count as changed.
  return ['-C', root, '-c', 'core.quotePath=false', '-c', 'diff.autoRefreshIndex=false', '-c', 'log.showSignature=false', '-c', 'diff.interHunkContext=0', '-c', `core.fsmonitor=${await monitor}`];
};

async function git(root: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const before = await settings(root);
  return new Promise((resolve, reject) => {
    runGit(
      [...before, ...args],
      {
        maxBuffer: 32 * 1024 * 1024,
        timeout: 15_000,
        // This runs in the background while the developer and the agent use git:
        // never take the index lock out from under them.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** How a git command ended, whatever its exit status: for commands whose status is part of the answer. */
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run git and report rather than throw. `input` goes to its stdin; `env` is
 * added to the environment (an index of its own, a fixed identity). `signal`: kills it.
 */
export async function gitResult(root: string, args: string[], options: { input?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<GitResult> {
  const before = await settings(root);
  return new Promise((resolve) => {
    runGit(
      [...before, ...args],
      { maxBuffer: 32 * 1024 * 1024, timeout: options.timeoutMs ?? 30_000, env: { ...process.env, ...options.env }, ...(options.signal ? { signal: options.signal, killSignal: 'SIGKILL' } : {}) },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr }),
      options.input,
    );
  });
}

/** Like `git`, but null instead of throwing: most questions here have "no" as a normal answer. */
const tryGit = (root: string, args: string[], env?: Record<string, string>): Promise<string | null> => git(root, args, env).then((out) => out, () => null);

const splitNul = (out: string | null): string[] => (out ? out.split('\0').filter(Boolean) : []);

/** Another one each time git writes the index, as a commit, a reset or a switch of branch does: after the files, and until then there is a lock. */
export function indexStamp(gitDir: string): string {
  const index = statSync(join(gitDir, 'index'), { throwIfNoEntry: false });
  return [index?.ino, index?.mtimeMs, index?.size].join();
}

let copied = '';
let copying = false;
/** Whether the time of a folder says that a file is new in it. Asked once: a process works on one checkout. */
let folders: Promise<boolean> | null = null;
// On Windows, also seen from WSL (9p), that time may come later than the file: git's own `scalar` does not rely on it there either.
const timedFolders = async (root: string): Promise<boolean> =>
  process.platform !== 'win32' && statfsSync(root).type !== 0x01021997 && (await gitResult(root, ['config', '--type=bool', '--get', 'core.untrackedCache'])).stdout.trim() !== 'false';

/** The copy of git's index that `lookAt` makes, while git's own is the one it was made of. */
function ownIndex(root: string): Record<string, string> {
  const gitDir = findRepo(root)?.gitDir ?? root;
  const own = join(gitDir, 'coop', 'scan.index');
  // Without the file git would take every file for deleted.
  return gitDir + indexStamp(gitDir) === copied && existsSync(own) ? { GIT_INDEX_FILE: own } : {};
}

let inside: Promise<string[]> | null = null;
/**
 * For a look at a checkout with submodules: whether one is on another commit, which git sees at once, and not whether its files changed. For that git starts a
 * `status` in each, about 50 ms for 3,000 files, and nothing of it is a change of this repository. What the developer or `.gitmodules` says of it stays. Asked once, as above.
 */
const notInside = async (root: string): Promise<string[]> =>
  existsSync(join(root, '.gitmodules')) ? (inside ??= gitResult(root, ['config', '--get', 'diff.ignoreSubmodules']).then(({ code }) => (code === 0 ? [] : ['-c', 'diff.ignoreSubmodules=dirty']))) : [];

/**
 * `git status` with git's index as it is now, in a copy of co-op's own where git writes what it found: the times of the files, which in git's own are missing
 * or old for nearly all files of a new worktree, and the new files of each folder. Without them git reads each of those files and opens every folder at every look,
 * until it writes its own index, which co-op never makes it do.
 */
async function lookAt(root: string, args: string[]): Promise<string> {
  const gitDir = findRepo(root)?.gitDir ?? root;
  const [index, own, of] = [join(gitDir, 'index'), join(gitDir, 'coop', 'scan.index'), gitDir + indexStamp(gitDir)];
  // A file as old as the index, to the second, may have changed after it: git looks at its text, and has to do so in the copy too.
  const at = Math.floor((statOf(index)?.mtimeMs ?? Infinity) / 1000);
  // In the second in which git wrote the files, the copy would be as old as they are: a later look makes it.
  if (!copying && Date.now() / 1000 >= at + 1 && !ownIndex(root).GIT_INDEX_FILE) {
    copying = true;
    try {
      copyFileSync(index, `${own}.new`);
      utimesSync(`${own}.new`, at, at);
      const cache = (await (folders ??= timedFolders(root))) ? ['-c', 'core.untrackedCache=true', '-c', 'status.showUntrackedFiles=all'] : [];
      // git would write the index of a submodule as well, which is the developer's.
      const modules = existsSync(join(root, '.gitmodules'));
      const start = Math.floor(Date.now() / 1000);
      // Without the developer's hook for a written index.
      const out = await git(root, [...cache, '-c', 'core.splitIndex=false', '-c', `core.hooksPath=${join(gitDir, 'coop')}`, ...args, ...(modules ? ['--ignore-submodules=all'] : [])], { GIT_INDEX_FILE: `${own}.new`, GIT_OPTIONAL_LOCKS: '1' });
      // git compares whole seconds: what changed after git had looked at it, in the same one, has to count as changed.
      utimesSync(`${own}.new`, start, start);
      // Another git may be reading the last one.
      renameSync(`${own}.new`, own);
      copied = of;
      if (!modules) return out;
    } catch {
      // No room on the disk, or Windows does not replace a file that another git reads: git's own index does.
    } finally {
      copying = false;
    }
  }
  return git(root, args, ownIndex(root));
}

/** The working tree as one `git status` sees it. */
export interface TreeStatus {
  /** During a rebase, the branch being rebased: git says that HEAD is detached until it ends. */
  branch: string;
  /** What HEAD is on while `branch` is being rebased, as a detached HEAD is called; null otherwise. */
  rebasing: string | null;
  head: string | null;
  /** Files git does not track yet (ignored files excluded). */
  untracked: string[];
  /** While this stays the same, `git diff` against one commit does too. */
  state: string;
}

/** The branch that a rebase under way will move when it ends; null when there is none. */
export function rebasedBranch(gitDir: string): string | null {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    try {
      const name = /^refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, dir, 'head-name'), 'utf8'))?.[1];
      if (name) return name;
    } catch {
      // No such rebase.
    }
  }
  return null;
}

/** The files changed by the commits that a rebase under way has still to make: until then what is on disk is not what the branch has of them. shortcut: not known of `git rebase --apply`. */
export async function stillToCome(root: string, gitDir: string): Promise<string[]> {
  let todo: string;
  try {
    todo = readFileSync(join(gitDir, 'rebase-merge', 'git-rebase-todo'), 'utf8');
  } catch {
    return [];
  }
  const commits = [...todo.matchAll(/^(?:p|pick|r|reword|e|edit|s|squash|f|fixup)(?: -[cC])? ([0-9a-f]+)/gm)].map(([, commit]) => commit as string);
  return commits.length ? splitNul(await tryGit(root, ['show', '--format=', '--name-only', '--no-renames', '-z', ...commits])) : [];
}

/** What git said of HEAD in a repository in the reftable format, and the state of its references then. */
let headAsked = { at: '', name: '' };

/** The branch that .git says is checked out at this moment, or being rebased, without asking git; '' when there is none. */
export function branchOnDisk(gitDir: string): string {
  try {
    const name = rebasedBranch(gitDir) ?? /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, 'HEAD'), 'utf8'))?.[1] ?? '';
    // What the file says in the reftable format, where only git can read the branch: asked once for each change of a reference.
    if (name !== '.invalid') return name;
    const { ino, mtimeMs } = statSync(join(gitDir, 'reftable', 'tables.list'));
    const at = `${gitDir}|${ino}|${mtimeMs}`;
    if (headAsked.at !== at) headAsked = { at, name: spawnSync(program, ['--git-dir', gitDir, 'symbolic-ref', '--quiet', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 }).stdout.trim().replace(/^refs\/heads\//, '') };
    return headAsked.name;
  } catch {
    return '';
  }
}

/**
 * The branches HEAD was on before `branch`, the last one first, for as long as each was left for the next at the
 * same commit: `branch` was made from it (`git checkout -b`), or is its new name (`git branch -m`).
 */
export async function cameFrom(root: string, branch: string): Promise<string[]> {
  const moves = ((await tryGit(root, ['log', '-g', '-n', '500', '--format=%H%x09%gs', 'HEAD', '--'])) ?? '').split('\n').map((line) => line.split('\t') as [string, string?]);
  const names: string[] = [];
  let at = branch;
  for (const [i, [commit, what = '']] of moves.entries()) {
    const renamed = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/.exec(what);
    const move = renamed ?? /^checkout: moving from (\S+) to (\S+)$/.exec(what);
    if (move?.[2] !== at) continue;
    if (!renamed && moves[i + 1]?.[0] !== commit) break;
    names.push((at = move[1] as string));
  }
  return names;
}

/** The newest entries of HEAD's reflog, the newest first, each as one line: the commit, the time in seconds, what was done. */
const headLog = async (root: string, most: number): Promise<string[]> => ((await tryGit(root, ['log', '-g', '-n', String(most), '--date=unix', '--format=%H%x09%gd%x09%gs', 'HEAD', '--'])) ?? '').split('\n').filter(Boolean);

/** HEAD's newest reflog entry: what `headMoves` counts from. Empty without a reflog. */
export const headMark = async (root: string): Promise<string> => (await headLog(root, 1))[0] ?? '';

/**
 * Of `branches`, those that a commit of `base..head` brought whole: the commit each was at when HEAD last left it (`tip`), deleted since or not, and the files it changed.
 * Such a commit is what git makes of its parent and that one, merged or squashed, with nothing left out or added.
 * shortcut: the oldest five that changed the very files of the branch are tried, and none is found where part of its work was on main before.
 */
export async function broughtWhole({ root }: Repo, base: string, head: string, branches: string[]): Promise<{ tip: string; files: string[] }[]> {
  const names = ['--no-renames', '--name-only'];
  // Asked of git: in the reftable format no file holds the log. What HEAD was on when it left a branch is the entry before that one.
  const left = branches.length ? await headLog(root, 10_000) : [];
  const tips = new Set(branches.flatMap((branch) => left.find((_, i) => left[i - 1]?.includes(`\tcheckout: moving from ${branch} to `))?.split('\t')[0] ?? []));
  if (!tips.size) return [];
  const own = tryGit(root, ['log', '--first-parent', '-n', '50', ...names, '--format=%x00%H %T', `${base}..${head}`, '--']);
  const found = [...tips].map(async (tip) => {
    const [log, changed] = await Promise.all([own, tryGit(root, ['diff', ...names, `${base}...${tip}`, '--'])]);
    const files = (changed ?? '').split('\n').filter(Boolean);
    const commits = splitNul(log).map((entry) => entry.split('\n').filter(Boolean)).filter(([, ...theirs]) => files.length && theirs.join('\n') === files.join('\n'));
    const whole = await Promise.all(commits.slice(-5).map(async ([name = '']) => {
      const [commit, tree] = name.split(' ');
      return (await tryGit(root, ['merge-tree', '--write-tree', `${commit}^`, tip]))?.trim() === tree;
    }));
    return whole.includes(true) ? [{ tip, files }] : [];
  });
  return (await Promise.all(found)).flat();
}

/**
 * What HEAD's reflog lists since `mark` was its newest entry, the oldest first, each with the commit HEAD was then on and the
 * file as it is there; before them the commit it was on at `mark`. Without a mark (taken with an older co-op), since `at`.
 */
export async function headMoves(root: string, path: string, mark: string | null, at: number): Promise<{ commit: string; what: string; text: string | null }[]> {
  const log = await headLog(root, 500);
  const time = (line: string) => Number(/@\{(\d+)\}/.exec(line)?.[1]);
  // Of two alike the older: they are of the same second and the same commit.
  const known = mark ? log.lastIndexOf(mark) : -1;
  const before = mark === '' ? -1 : known >= 0 ? known : log.findIndex((line) => time(line) < Math.floor(at / 1000));
  const since = (before < 0 ? log : log.slice(0, before + 1)).reverse().map((line) => line.split('\t'));
  const texts = await filesAt(root, since.map(([commit]) => `${commit}:${path}`));
  return texts ? since.map(([commit = '', , what = ''], i) => ({ commit, what: before >= 0 && i === 0 ? '' : what, text: texts[i] as string | null })) : [];
}

/** The branch HEAD is on, without a look at the files; '' when it is on none. Not with `--short`: beside a tag of the same name that says `heads/<branch>`. */
export const branchNow = async (root: string): Promise<string> => (await tryGit(root, ['symbolic-ref', '--quiet', 'HEAD']))?.trim().replace(/^refs\/heads\//, '') ?? '';

/** A branch name that is a commit instead: see `treeStatus`. */
export const isDetached = (branch: string): boolean => branch.startsWith('detached@');

/** What is at a path; undefined also for a link that leads round in a circle or into a closed folder, which git lists like any other. */
export function statOf(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** Not a link to a folder, such as `node_modules` in a worktree, nor another checkout inside this one: git lists each as one new name. */
const isFile = (root: string) => (path: string): boolean => !statOf(join(root, path))?.isDirectory();

/** `calm`: nobody waits for it. On macOS git's threads wait for each other at the disk: done sooner, at almost three times the processor time. */
export async function treeStatus(root: string, calm = false): Promise<TreeStatus> {
  const out = await lookAt(root, [...(await notInside(root)), ...(calm && process.platform === 'darwin' ? ['-c', 'core.preloadIndex=false'] : []), '-c', 'status.renames=false', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=all', '-z']);
  const untracked: string[] = [];
  const tracked: string[] = [];
  let head: string | null = null;
  let branch = '';
  for (const line of splitNul(out)) {
    if (line.startsWith('? ')) untracked.push(line.slice(2));
    else if (line.startsWith('# branch.oid ')) head = line.slice(13) === '(initial)' ? null : line.slice(13);
    else if (line.startsWith('# branch.head ')) branch = line.slice(14);
    // The path is the last field, after 8 others, or 10 where a merge left conflicts.
    else if (/^[1u] /.test(line)) tracked.push(line.split(' ').slice(line[0] === '1' ? 8 : 10).join(' '));
  }
  if (branch === '(detached)') branch = head ? `detached@${(await tryGit(root, ['rev-parse', '--short', head]))?.trim() || head.slice(0, 7)}` : 'no-commits';
  let rebasing: string | null = null;
  if (branch.startsWith('detached@')) {
    const rebased = rebasedBranch(findRepo(root)?.gitDir ?? '');
    if (rebased) [branch, rebasing] = [rebased, branch];
  }
  // status says that a file differs from the index, not what is in it: its size and times do, as they do for git.
  const stamps = tracked.map((path) => {
    const stat = statOf(join(root, path));
    return stat ? `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : '';
  });
  return { branch, rebasing, head, untracked: untracked.filter(isFile(root)), state: [out, ...stamps].join('\n') };
}

export async function gitUserName(root: string): Promise<string | null> {
  return (await tryGit(root, ['config', '--get', 'user.name']))?.trim() || null;
}

/** Other names of the same host: ssh over the https port, and Azure DevOps, whose ssh has a host of its own. */
const SAME_HOST: Record<string, string> = {
  'ssh.github.com': 'github.com',
  'altssh.gitlab.com': 'gitlab.com',
  'altssh.bitbucket.org': 'bitbucket.org',
  'ssh.dev.azure.com': 'dev.azure.com',
  'vs-ssh.visualstudio.com': 'dev.azure.com',
};

/** Hosts where `scm/` at the start of a path is a group or an owner of that name, never the prefix of a Bitbucket Server. */
const SCM_IS_A_NAME = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'dev.azure.com'];

/** The host and path of a remote URL, without user, password, port or query; null for a path on this machine. */
export function splitRemote(url: string): { host: string; path: string; ssh: boolean } | null {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
  if (scheme) {
    if (scheme[1]!.toLowerCase() === 'file') return null;
    const [, host, path] = /^(?:[^/]*@)?([^/]*)(.*)$/.exec(scheme[2]!.replace(/[?#].*$/, ''))!;
    return { host: host!.replace(/:\d*$/, ''), path: path!, ssh: /ssh/i.test(scheme[1]!) };
  }
  // scp-like syntax: [user@]host:path. A single letter is a drive on Windows.
  const scp = /^(?:[^/\s]*@)?([^@:/\s]{2,}):(.+)$/.exec(url);
  return scp ? { host: scp[1]!, path: scp[2]!, ssh: true } : null;
}

/**
 * Reduce a remote URL to `host/path` in lower case, so that every way of writing
 * the same repository lands in the same room. Local paths are kept as they are.
 * `realHost`: what an ssh alias in the URL stands for.
 */
export function normalizeRemote(url: string, realHost?: string): string {
  const remote = splitRemote(url.trim());
  const tidy = (path: string) => path.replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!remote) return tidy(url.trim().replace(/^file:\/\//i, ''));
  let host = (realHost ?? remote.host).toLowerCase();
  host = SAME_HOST[host] ?? host;
  let path = tidy(remote.path).toLowerCase().replace(/\/{2,}/g, '/').replace(/^\//, '');
  const organization = /^([^.]+)\.visualstudio\.com$/.exec(host)?.[1];
  if (organization) {
    host = 'dev.azure.com';
    path = `${organization}/${path.replace(/^defaultcollection\//, '')}`;
  }
  // Azure DevOps: `v3/org/project/repo` over ssh, `org/project/_git/repo` over https (`org/_git/repo` when both have one name).
  if (host === 'dev.azure.com') path = path.replace(/^v3\//, '').replace(/^([^/]+)\/_git\/([^/]+)$/, '$1/$2/$2').replace('/_git/', '/');
  // Bitbucket Server: `scm/project/repo` over https, `project/repo` over ssh. On the hosts above `scm/` is part of the path.
  if (!SCM_IS_A_NAME.includes(host)) path = path.replace(/^scm\/([^/]+\/[^/]+)$/, '$1');
  return path ? `${host}/${path}` : host;
}

/** The host an ssh remote really names, read from the developer's ssh configuration without connecting; undefined when there is nothing better than the name as written. */
function sshHost(url: string): Promise<string | undefined> {
  const remote = splitRemote(url);
  if (!remote?.ssh || remote.host.startsWith('-')) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('ssh', ['-G', remote.host], { timeout: 2_000, windowsHide: true }, (error, stdout) => {
      const real = error ? undefined : /^hostname (\S+)$/m.exec(stdout)?.[1];
      // A full name that this machine reaches at an address of its own: teammates know it by the name.
      resolve(real && isIP(real) && remote.host.includes('.') ? undefined : real);
    });
  });
}

/** `github.com/acme/shop`, as people write it. */
export const bareAddress = (url: string): boolean => /^[^./\\\s:@][^/\\\s:@]*\.[^/\\\s:@]+\//.test(url);
/** `normalizeRemote` for an address a person wrote. */
export const writtenAddress = (url: string): string => normalizeRemote(bareAddress(url) ? `https://${url}` : url);

const remotes = new Map<string, string>();
/**
 * The repository a remote of this checkout names; null when there is no such remote. Asked once per process, but again while there is none:
 * a daemon stays on the board it started on, and a session, a process of its own, that finds another address starts a new one (#448).
 */
async function remoteKey(root: string, remote: string): Promise<string | null> {
  const known = remotes.get(`${root}|${remote}`);
  if (known) return known;
  const written = (await tryGit(root, ['config', '--get', `remote.${remote}.url`]))?.trim();
  if (!written) return null;
  // Spelled out where the developer's git configuration shortens it (`insteadOf`); this does not use the network.
  const spelled = (await tryGit(root, ['ls-remote', '--get-url', remote]))?.trim();
  const url = spelled || written;
  const host = await sshHost(url);
  const key = normalizeRemote(url, host);
  // Not one that git or ssh failed to spell out: a second try may.
  if (spelled && (host || !splitRemote(url)?.ssh)) remotes.set(`${root}|${remote}`, key);
  return key;
}

/** The project whose board a fork is on, and the remote of this checkout that is that project. */
export interface Project {
  key: string;
  remote: string;
}

/** `board` in a `.coop.json` whose `forks` list the repository `origin`, or any when that is null; else null. */
function boardFor(origin: string | null, json: string | null): string | null {
  try {
    const { board, forks } = JSON.parse((json ?? '{}').replace(/^\uFEFF/, '')) as { board?: unknown; forks?: unknown };
    if (typeof board !== 'string' || !Array.isArray(forks)) return null;
    return !origin || forks.some((fork) => typeof fork === 'string' && writtenAddress(fork.trim()) === origin) ? writtenAddress(board.trim()) : null;
  } catch {
    return null;
  }
}

/** The `.coop.json` on a remote's main, which only who can merge there writes; null when it has none. */
export async function settingsOnMain(root: string, remote: string): Promise<string | null> {
  let json: string | null = null;
  for (const branch of ['HEAD', 'main', 'master', 'trunk']) json ??= await fileAt(root, `refs/remotes/${remote}/${branch}`, '.coop.json');
  return json;
}

/**
 * The project this checkout's `origin` is a fork of, when both sides say so: the developer has the project as the
 * remote `upstream`, and `.coop.json` on the project's main lists the fork. An `upstream` alone proves nothing: a
 * private copy of a public project has one too, and what is done there must not be told to the public project's
 * board. Nor does a remote with another name: a contributor's, added to look at their work, can list this repository.
 */
async function findProject(root: string): Promise<Project | null> {
  const remote = 'upstream';
  const [origin, key] = await Promise.all([remoteKey(root, 'origin'), remoteKey(root, remote)]);
  if (!origin || !key || key === origin) return null;
  return boardFor(origin, await settingsOnMain(root, remote)) === key ? { key, remote } : null;
}

const projects = new Map<string, Promise<Project | null>>();
/** `findProject`, asked once per process: the board and the main a daemon compares with never change apart. */
export function projectOf(root: string): Promise<Project | null> {
  let project = projects.get(root);
  if (!project) projects.set(root, (project = findProject(root)));
  return project;
}

async function findMainRemote(root: string): Promise<string> {
  const project = await projectOf(root);
  if (project || (await remoteKey(root, 'origin'))) return project?.remote ?? 'origin';
  // Git lists them as they were added, the one cloned from first. A `develop` here can follow a contributor's fork, whose settings are not the project's.
  const set = (await tryGit(root, ['config', '--get-regexp', '^(remote\\..*\\.url|branch\\.(main|master|trunk|develop|dev)\\.remote)$'])) ?? '';
  const first = /^remote\.(\S+)\.url /m.exec(set)?.[1];
  return [...set.matchAll(/^branch\.\S+ (\w[\w.-]*)$/gm)].some(([, followed]) => followed === first) && first ? first : 'origin';
}

const mainRemotes = new Map<string, Promise<string>>();
/**
 * The remote whose main counts: the project's in a fork, else `origin`, else (`git clone -o acme`, `git remote rename origin upstream`)
 * the first one added, when the main branch here follows it. Asked once per process, as `projectOf`.
 */
export function mainRemote(root: string): Promise<string> {
  let remote = mainRemotes.get(root);
  if (!remote) mainRemotes.set(root, (remote = findMainRemote(root)));
  return remote;
}

/** The command that brings the main this checkout is measured against. */
export async function fetchMain(root: string): Promise<string> {
  const remote = await mainRemote(root);
  return remote === 'origin' ? 'git fetch' : `git fetch ${remote}`;
}

/** The command that brings the commit of main a teammate's branch starts from: in a shallow clone a plain fetch brings only what came after the clone. */
export async function fetchStart(root: string): Promise<string> {
  const fetch = await fetchMain(root);
  return (await tryGit(root, ['rev-parse', '--is-shallow-repository']))?.trim() === 'true' ? fetch.replace('fetch', 'fetch --unshallow') : fetch;
}

/** What `coop status` says of a checkout of a fork, whose daemon is on the board `key`; null when there is nothing to say. */
export async function forkNote(root: string, key: string | null): Promise<string | null> {
  const [origin, upstream, project] = await Promise.all([remoteKey(root, 'origin'), remoteKey(root, 'upstream'), projectOf(root)]);
  if (!origin) return null;
  if (project) {
    if (key !== project.key) return `${project.key} lists this fork, ${origin}: start a new session to be on its board`;
    return `this checkout is ${origin}, which ${project.key} lists as its fork: it is on that board and not on its own, and main is ${project.remote}'s`;
  }
  let here: string | null = null;
  try {
    here = readFileSync(join(root, '.coop.json'), 'utf8');
  } catch {
    // Most repositories have none.
  }
  // Fixed words: the address in the file is not one this developer chose.
  const listed = boardFor(origin, here);
  if (upstream && upstream !== origin && upstream !== key) {
    // A hint for this line only: the file says the project already lists the fork, so only fetching (or naming its main) is missing.
    if (listed === upstream && (await settingsOnMain(root, 'upstream')) === null) {
      const refs = ((await tryGit(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes/upstream'])) ?? '').trim().split(/\r?\n/).filter(Boolean);
      if (refs.length === 0) return "the project lists this fork in .coop.json, but its main is not here. To be on the project's board: git fetch upstream and start a new session";
      // No upstream/HEAD: git older than 2.48 does not record which branch is main when fetching.
      if (!refs.some((ref) => /^refs\/remotes\/upstream\/(HEAD|main|master|trunk)$/.test(ref))) return "the project lists this fork in .coop.json, but its main branch has another name. To be on the project's board: git remote set-head upstream -a and start a new session";
    }
    return `on its own board, not on that of ${upstream} (remote upstream). To share that one, .coop.json on the project's main must have "board": "${upstream}" and "forks": ["${origin}"]; then git fetch upstream and start a new session`;
  }
  if (listed && listed !== origin && listed !== key) return "the project lists this fork in .coop.json, but its main is not here. To be on the project's board: git remote add upstream <the project's address>, git fetch upstream, and start a new session";
  const theirs = boardFor(null, here);
  return theirs && theirs !== origin && theirs !== key
    ? `the .coop.json here lists the forks of a project, and not this one. To be on the project's board: have "${origin}" added to "forks" on the project's main, then git remote add upstream <the project's address>, git fetch upstream, and start a new session. If this is the project itself, "board" there must be "${origin}"`
    : null;
}

/** What identifies "the same repository" across machines: the project a fork belongs to, else the origin URL, else the root commit. */
export async function repoKey(root: string): Promise<string | null> {
  const key = (await projectOf(root))?.key ?? (await remoteKey(root, 'origin'));
  if (key) return key;
  const first = (await tryGit(root, ['rev-list', '--max-parents=0', 'HEAD']))?.trim().split('\n')[0];
  return first ? `root:${first}` : null;
}

/** Stays as it is in all of 2.x, like what `repoKey` gives: with another name, two versions sit on two boards and nobody is told. */
export function roomFor(key: string): string {
  return createHash('sha256').update(`coop:1:${key}`).digest('hex').slice(0, 32);
}

/** Where a branch with one of these names may be: on the remote, then here. */
const refsOf = (remote: string, names: string[]): string[] => ['remotes/' + remote, 'heads'].flatMap((where) => names.map((name) => `refs/${where}/${name}`));

/** The branch this checkout's work goes to, and the commit it forked from it at. */
interface Trunk {
  ref: string | null;
  /** The commit that branch is at. */
  tip: string | null;
  base: string;
  /** Of a release branch: the commit that the main it was made from is at. */
  cutFrom?: string;
}
/** The last answer, by the commits it was worked out from: this is asked at every scan and hook. */
let lastTrunk: { key: string; trunk: Trunk } | null = null;

const REFS = ['for-each-ref', '--format=%(refname) %(objectname) %(symref)'];
/** Every branch here and on the remote whose main counts, each with its commit; null when git does not answer. */
export const branchRefs = async (root: string): Promise<string | null> => tryGit(root, [...REFS, `refs/remotes/${await mainRemote(root)}`, 'refs/heads']);

/** The commits being merged into this checkout, while a merge waits for its conflicts to be resolved. */
export function merging(root: string): string[] {
  try {
    return readFileSync(join(findRepo(root)?.gitDir ?? root, 'MERGE_HEAD'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** What HEAD's reflog says of a commit that was made here, and not of one that a clone, a checkout, a reset or a fast-forward brought. */
const MADE = /^(?:commit|cherry-pick|revert|am)\b|\((?:pick|reword|edit|squash|fixup|continue)\): |: Merge made by /;

/**
 * Where the work in a shallow clone without main began, as CI makes it: under the oldest commit that was made here (#1144). HEAD itself when there is none, or in any other clone.
 * Not where its history was cut: that can be an old commit of main, and what others merged since would pass for work of this checkout.
 * shortcut: in a clone that is kept from job to job, a commit of an older job counts also when main has it by now, give that clone its whole history if that is met.
 */
async function startedFrom(root: string, head: string): Promise<string> {
  if ((await tryGit(root, ['rev-parse', '--is-shallow-repository']))?.trim() !== 'true') return head;
  const [log, history] = await Promise.all([headLog(root, 500), tryGit(root, ['rev-list', '--first-parent', '-n', '500', head])]);
  const made = new Set(log.map((line) => line.split('\t')).filter(([, , what = '']) => MADE.test(what)).map(([commit]) => commit));
  const commits = (history ?? '').split('\n').filter(Boolean);
  return commits[commits.findLastIndex((commit) => made.has(commit)) + 1] ?? head;
}

/**
 * The main branch, or `develop`, a release branch or another with a main's name when this checkout forked from that. Which one is told by their first-parent
 * histories, where each one's own commits are: a branch forked from the one it has the later commit of. Work forked
 * from main and merged into develop to be tried there is not on that history, so it still counts against main.
 * Null when there is no commit at all. `knownHead`: HEAD, `knownRefs`: `branchRefs`, when these are being asked for already.
 */
export async function trunkOf(root: string, knownHead?: Promise<string | null>, knownRefs?: Promise<string | null>): Promise<Trunk | null> {
  // A fork's own main is as old as its last sync: what counts is the project's.
  const remote = await mainRemote(root);
  const remoteHead = `refs/remotes/${remote}/HEAD`;
  const [mainRefs, developRefs] = [refsOf(remote, ['main', 'master', 'trunk']), refsOf(remote, ['develop', 'dev'])];
  const wanted = [remoteHead, ...mainRefs, ...developRefs];
  const release = `refs/remotes/${remote}/release`;
  const releaseRefs = [release, `${release}s`, `${release}-*`];
  const [head, refs] = await Promise.all([
    knownHead ?? headCommit(root),
    knownRefs ?? tryGit(root, [...REFS, ...wanted, ...releaseRefs]),
  ]);
  if (!head) return null;
  // A branch that is itself called so may be the preparation of a release: a change like any other, until it is merged.
  const itself = `refs/remotes/${remote}/${branchOnDisk(findRepo(root)?.gitDir ?? '')}`;
  const isRelease = (ref: string): boolean => ref.startsWith(release) && /^(?:s?\/|-)./.test(ref.slice(release.length)) && ref !== itself;
  const counts = (ref: string): boolean => wanted.includes(ref) || isRelease(ref);
  const listed = (refs ?? '').split('\n').filter((line) => counts(line.split(' ', 1)[0] as string)).join('\n');
  // What main brings in a merge that is not committed yet is not this checkout's change.
  const heads = [head, ...merging(root)];
  const key = `${heads}\n${listed}`;
  if (lastTrunk?.key === key) return lastTrunk.trunk;
  const tips = new Map<string, string>();
  let defaultRef = '';
  for (const line of listed.split('\n')) {
    const [name = '', tip = '', target] = line.split(' ');
    if (name === remoteHead) defaultRef = target || name;
    if (tip) tips.set(name === remoteHead ? defaultRef : name, tip);
  }
  // Git is not asked for a commit and itself.
  const mergeBase = async (tip: string): Promise<string> => heads.includes(tip) ? tip : (await tryGit(root, ['merge-base', tip, ...heads]))?.trim() ?? '';
  /** The newest commit of a branch's first-parent history that this checkout has: that history without `had`. */
  const leftAt = async (tip: string, had: string[]): Promise<string | undefined> => {
    const missing = await tryGit(root, ['rev-list', '--first-parent', '--parents', tip, ...had]);
    return missing === '' ? tip : missing?.trim().split('\n').pop()?.split(' ')[1];
  };

  const mains = [defaultRef, ...mainRefs].filter((ref) => tips.has(ref));
  // No main branch to compare with: only uncommitted work counts, and in a shallow clone what was committed in it.
  let trunk: Trunk = { ref: mains[0] ?? null, tip: null, base: '' };
  for (const ref of mains) {
    const base = await mergeBase(tips.get(ref) as string);
    if (!base) continue;
    trunk = { ref, tip: tips.get(ref) as string, base };
    break;
  }
  const main = trunk.base ? (tips.get(trunk.ref as string) as string) : null;
  /** Whether this checkout's commits came to `main` as another commit, by a merge of `tip`'s branch, where they landed: merging them there changes nothing. Before git 2.38: no. */
  const cameBy = async (tip: string): Promise<boolean> => {
    if (trunk.base === head) return false;
    // The newest commit of that branch that is on `main`'s own history, and the newest that `main` has at all: there may be later ones, not merged back yet.
    const own = await leftAt(tip, ['--exclude-first-parent-only', `^${main}`]);
    const back = own === tip ? own : await leftAt(tip, [`^${main}`]);
    if (!back || back === own) return false;
    const [tree, ...merged] = await Promise.all([tryGit(root, ['rev-parse', `${back}^{tree}`]), ...heads.map((commit) => tryGit(root, ['merge-tree', '--write-tree', back, commit]))]);
    return tree !== null && merged.every((result) => result === tree);
  };
  for (const ref of [...developRefs, ...mainRefs]) {
    const tip = tips.get(ref);
    // A local develop beside a remote main was never pushed: what is on it is this developer's unmerged work.
    if (!tip || tip === main || (main && ref.startsWith('refs/heads/') && trunk.ref?.startsWith('refs/remotes/'))) continue;
    // Work from develop into which main was merged, as after a hotfix, is still develop's: of a main only what HEAD's own first-parent history has counts.
    const had = mainRefs.includes(ref) ? ['--exclude-first-parent-only', `^${head}`] : heads.map((commit) => `^${commit}`);
    const here = await leftAt(tip, had);
    if (!here) continue;
    if (main) {
      const there = await leftAt(main, had);
      // A hotfix from a commit that both have, as where a release only moves main up to develop, is main's once it was squashed there and main merged back.
      const its = here === there ? mainRefs.includes(ref) && (await cameBy(tip)) : there && (await gitResult(root, ['merge-base', '--is-ancestor', here, there])).code === 1;
      if (!its) continue;
    }
    trunk = { ref, tip, base: await mergeBase(tip) };
    break;
  }
  // Not remembered: in a shallow clone a fetch can bring the common commit without moving any branch.
  if (!trunk.base) return { ...trunk, base: await startedFrom(root, head) };
  // A fix for a release goes there: what only that branch has is not this checkout's change, and a teammate on main is not to take it along.
  const onto = trunk.tip;
  const first = onto && trunk.base !== head && [...tips.keys()].some(isRelease) ? (await tryGit(root, ['rev-list', '--first-parent', `${onto}..${head}`]))?.trim().split('\n').pop() : '';
  const having = first ? await tryGit(root, ['for-each-ref', '--sort=version:refname', '--format=%(refname)', `--contains=${first}`, ...releaseRefs]) : '';
  let least = Infinity;
  for (const ref of (having ?? '').split('\n').filter((name) => isRelease(name) && tips.has(name))) {
    const tip = tips.get(ref) as string;
    // Only merged there, as into a staging branch, it still counts against main. Of a release made from another, the nearer one.
    const here = await leftAt(tip, ['--exclude-first-parent-only', `^${head}`]);
    if (!here || (await gitResult(root, ['merge-base', '--is-ancestor', here, onto as string])).code !== 1) continue;
    const ahead = Number(await tryGit(root, ['rev-list', '--count', `${tip}..${head}`]));
    if (ahead < least) [least, trunk] = [ahead, { ref, tip, base: await mergeBase(tip), cutFrom: onto as string }];
  }
  lastTrunk = { key, trunk };
  return trunk;
}

/** The commit this checkout's work is measured against: where it forked from `mainRef`. Null when there is no commit at all. */
export const baseCommit = async (root: string): Promise<string | null> => (await trunkOf(root))?.base ?? null;

/** The main branch, or the develop this checkout forked from, as last seen on the remote; else the local one. */
export const mainRef = async (root: string): Promise<string | null> => (await trunkOf(root))?.ref ?? null;

/**
 * Whether a branch that started at `base` goes to another one than `trunk`, which is not to get its work with a fix: to main where this is a release, to develop where
 * this is main. By the commits that one has on its own first-parent history, as in `trunkOf`. `refs`: `branchRefs`.
 */
export async function startsElsewhere(root: string, { ref, cutFrom }: Pick<Trunk, 'ref' | 'cutFrom'>, base: string, refs: string): Promise<boolean> {
  const isOwn = async (of: string, other: string): Promise<boolean | undefined> => (await tryGit(root, ['rev-list', '--first-parent', of, '--exclude-first-parent-only', `^${other}`]))?.includes(base);
  if (!ref) return false;
  if (cutFrom) return (await isOwn(ref, cutFrom)) === false;
  for (const develop of refsOf(await mainRemote(root), ['develop', 'dev'])) if (develop !== ref && refs.includes(`${develop} `) && (await isOwn(develop, ref))) return true;
  return false;
}

/** How long the paths on one command line may be together: Windows takes 32,767 characters for all of it. */
const MAX_PATHS_LENGTH = 24_000;
/** Not a name that git would not know again as an argument: one that is not UTF-8, or that git on macOS composes. */
const staysItself = (name: string): boolean => !name.includes('\uFFFD') && name === name.normalize('NFC');
/** `args` in as few parts as command lines hold. */
function commandLines(args: string[]): string[][] {
  const lines: string[][] = [];
  let left = 0;
  for (const arg of args) {
    left -= arg.length + 1;
    if (left < 0) {
      lines.push([]);
      left = MAX_PATHS_LENGTH - arg.length;
    }
    (lines.at(-1) as string[]).push(arg);
  }
  return lines;
}

/**
 * Every tracked path that differs from `base` in the working tree, committed or not; null when git cannot tell.
 * `gone`: those of them that git has as deleted, even where a file it ignores is still on disk.
 * `added`: those that `base` does not have.
 * `among`: git looks at these files only, if a command line can hold them.
 */
export async function changedFiles(root: string, base: string, among: string[] = []): Promise<{ files: string[]; gone: string[]; added: string[] } | null> {
  const names = among.join(' ');
  const paths = names.length > MAX_PATHS_LENGTH || !staysItself(names) ? [] : among;
  const outside = await notInside(root);
  const index = ownIndex(root);
  const list = (...count: string[]) => tryGit(root, [...outside, '--literal-pathspecs', 'diff', '--raw', '--no-abbrev', ...count, '--no-renames', '-z', base, '--', ...paths], index);
  const counts = await list('--numstat');
  // One file that git cannot read (no permission, a filter that is not installed) fails the count of all: listed without it.
  const out = counts ?? (await list());
  if (out === null) return null;
  const fields = splitNul(out);
  const raw = new Map<string, string>();
  let i = 0;
  for (; fields[i]?.startsWith(':'); i += 2) raw.set(fields[i + 1] as string, fields[i] as string);
  // A file only written again as it was is in the first list too: the second leaves it out, unless it is binary.
  const counted = new Map(fields.slice(i).map((line) => [line.split('\t').slice(2).join('\t'), line[0]]));
  const before = (path: string) => /^:(100\d+) \1 (\w+) 0+ M$/.exec(raw.get(path) as string)?.[2];
  const files = [...raw.keys()].filter((path) => counts === null || counted.has(path) || !before(path)).sort();
  const binary = files.filter((path) => counted.get(path) === '-' && before(path) && !path.includes('\n'));
  const now = binary.length ? (await gitResult(root, ['hash-object', '--stdin-paths'], { input: binary.map((path) => `${path}\n`).join('') })).stdout.split('\n') : [];
  const same = new Set(binary.filter((path, at) => now[at] === before(path)));
  const as = (status: string) => [...raw].filter(([, line]) => line.endsWith(` ${status}`)).map(([path]) => path);
  return { files: files.filter((path) => !same.has(path)), gone: as('D'), added: as('A') };
}

/** `ask` about one file, together with all who ask until the last such git has ended: who takes a moved folder asks for each of its files (#353). Each is answered by a git that started after the question. */
function askTogether<T>(ask: (root: string, paths: string[]) => Promise<T>): (root: string, path: string) => Promise<T> {
  let next: { paths: string[]; answer: Promise<T> } | null = null;
  let last: Promise<unknown> = Promise.resolve();
  return (root, path) => {
    if (!next) {
      const paths: string[] = [];
      const answer = last.then(() => {
        next = null;
        return ask(root, paths);
      });
      next = { paths, answer };
      last = answer.catch(() => {});
    }
    next.paths.push(path);
    return next.answer;
  };
}

const checkIgnore = askTogether((root, paths) => gitResult(root, ['check-ignore', '-z', '--stdin'], { input: paths.map((one) => `${one}\0`).join('') }));

/** Whether git ignores `path` and does not have it in its index; null when git cannot tell. */
export async function isIgnored(root: string, path: string): Promise<boolean | null> {
  // Not with the others a name that git on macOS composes when it is an argument, or that does not come back as it was sent.
  if (Buffer.from(path.normalize('NFC')).toString() === path) {
    const { code, stdout } = await checkIgnore(root, path);
    if (code === 0 || code === 1) return splitNul(stdout).includes(path);
    // At one path that it refuses, as behind a link or in a submodule, git ends without a word on the others: each is asked for alone then.
    if (code !== 128) return null;
  }
  const { code } = await gitResult(root, ['check-ignore', '-q', '--', path]);
  return code === 0 ? true : code === 1 ? false : null;
}

/**
 * What git's index says of those of `paths` that it has. `hidden`: git is told not to look at them on disk, by a sparse checkout that keeps them away
 * or by hand (`git update-index --skip-worktree`, `--assume-unchanged`). `unmerged`: a merge, rebase or cherry-pick left conflicts in them that are not resolved yet. Null when git does not answer.
 */
async function indexFlags(root: string, paths: string[]): Promise<{ hidden: string[]; unmerged: string[] } | null> {
  const asked = new Set(paths);
  const ask = (part: string[]) => tryGit(root, ['--literal-pathspecs', 'ls-files', '-v', '--stage', '-z', '--', ...(part.every(staysItself) ? part : [])]);
  const listed = await Promise.all(commandLines([...asked]).map(ask));
  if (listed.includes(null)) return null;
  const lines = listed.flatMap(splitNul).map((line) => ({ line, path: line.slice(line.indexOf('\t') + 1) })).filter(({ path }) => asked.has(path));
  const those = (flag: RegExp) => lines.filter(({ line }) => flag.test(line)).map(({ path }) => path);
  return { hidden: those(/^[Sa-z] /), unmerged: those(/^\S+ \d+ \w+ [1-3]\t/) };
}
const flagsOf = askTogether(indexFlags);
export const isUnmerged = async (root: string, path: string): Promise<boolean> => (await flagsOf(root, path))?.unmerged.includes(path) ?? false;
/** The same of any file. */
export const hasUnmerged = async (root: string): Promise<boolean> => !!(await tryGit(root, ['ls-files', '--unmerged', '-z']));
export const isHidden = async (root: string, path: string): Promise<boolean | null> => (await flagsOf(root, path))?.hidden.includes(path) ?? null;
export const hiddenFiles = async (root: string, paths: string[]): Promise<string[] | null> => (await indexFlags(root, paths))?.hidden ?? null;

/** Whether the rules of this checkout's sparse checkout leave `path` out, also one that git does not have yet: `git add` would refuse it. An older git (before 2.41) cannot say: false. */
export async function outsideSparse(root: string, path: string): Promise<boolean> {
  if ((await tryGit(root, ['config', '--type=bool', 'core.sparseCheckout']))?.trim() !== 'true') return false;
  const { code, stdout } = await gitResult(root, ['sparse-checkout', 'check-rules', '-z'], { input: `${path}\0` });
  return code === 0 && !stdout;
}

/** The name that git has here for a file, `path` in any case; null when it has none. */
export async function trackedAs(root: string, path: string): Promise<string | null> {
  const names = splitNul(await tryGit(root, ['ls-files', '-z', '--', `:(icase,literal)${path}`]));
  return names.includes(path) ? path : (names[0] ?? null);
}

/** Files in the working tree that git does not track yet (ignored files excluded). */
export async function untrackedFiles(root: string): Promise<string[]> {
  return splitNul(await tryGit(root, ['ls-files', '--others', '--exclude-standard', '-z'])).filter(isFile(root));
}

/** Every file git knows in the working tree, tracked or new (ignored files excluded). `untracked`: the new ones, where they are known: looking for them takes nearly all of the time. */
export async function knownFiles(root: string, untracked?: string[]): Promise<string[]> {
  // One that was added to git since is in both.
  return [...new Set([...(untracked ?? []), ...splitNul(await tryGit(root, ['ls-files', '--cached', ...(untracked ? [] : ['--others', '--exclude-standard']), '-z']))])];
}

/**
 * Lines git offers as "the enclosing declaration" that say nothing about where
 * a change is: for a change near the top of a file the nearest line above it is
 * usually an import.
 */
const NOT_AN_AREA = /^(import\b|export\s+(\*|\{[^}]*\})\s+from\b|from\s+\S+\s+import\b|#\s*include\b|using\s|package\s|use\s|require\()/;

/** Source files, where the line git shows above a change is usually a declaration. */
const CODE_FILE = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|cs|java|kt|kts|scala|groovy|swift|go|rs|php|rb|py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|dart|lua|pl|pm|ex|exs|erl|hs|ml|mli|fs|fsx|clj|cljs|r|jl|vue|svelte|zig|nim|sol|sh|bash|zsh)$/i;
/**
 * Languages where a declaration may start without a keyword (`int main(`,
 * `void Foo::bar() const {`, `async load(id) {`, `init(x: Int) {`, `name() {` in a
 * shell script). Elsewhere (Python, Ruby, Go, Rust...) a declaration always
 * starts with one, and a line without it is not taken for one.
 */
const SIGNATURE_FILE = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|cs|java|kt|kts|groovy|swift|dart|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|sh|bash|zsh)$/i;
/** Of those, the ones whose style may put the brace of a function on the next line. */
const BRACE_BELOW_FILE = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|cs|java|groovy|dart)$/i;
const MODIFIER_WORDS = 'export|default|public|private|protected|internal|static|abstract|final|async|override|virtual|extern|inline|unsafe|open|sealed|data|partial|declare|local';
const MODIFIERS = String.raw`(?:(?:${MODIFIER_WORDS}|pub(?:\([\w\s:]*\))?)\s+)*`;
const NAME = String.raw`[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$~][\w$]*)*`;
/** `export function alpha(`, `def handle(`, `func (s *Server) Handle(`, `impl<T> Foo for`, `class Foo`. */
const DECLARED = new RegExp(
  String.raw`^${MODIFIERS}(function\*?|class|interface|struct|enum(?:\s+(?:class|struct))?|trait|impl|module|namespace|type|def|fn|func|fun|sub|proc|object|record|protocol|extension|defmodule|defp|defmacro)(?![\w$])\s*(?:<[^>]*>\s*)?(?:\([^)]*\)\s*)?(${NAME})`,
);
/**
 * What may follow a declared name: code (`(`, `{`, `<`, `:`, `=`, `extends`, `for`
 * in `impl Foo for Bar`, `do`, one type as in Go's `type Id int`), not words:
 * `type sk_live_... to unlock the admin panel` is a sentence.
 */
const DECLARED_REST = /^(?:\s*$|[(<[*;,]|\s*(?:[{:=<;]|->)|\s+(?:extends|implements|with|where|for|do|of|struct|interface|func|map\[|chan|inherits|final|sealed|derives|deriving)(?![\w$])|\s+[\w$.*[\]]+\s*[{;]?\s*$)/;
/** `export const useTasks = (`, `let load = async function`. A constant with a value is not one. */
const BOUND = new RegExp(String.raw`^${MODIFIERS}(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function(?![\w$])|\(|[A-Za-z_$][\w$]*\s*=>)`);
/** `public void handle(Request r) {`, `static int parse_args(int argc, char **argv)`, `Foo::bar() const {`. */
const SIGNATURE = new RegExp(String.raw`^((?:[\w$<>\[\],.*&:?@]+\s+)*?)[*&]*(${NAME})\s*\(`);
const NOT_A_NAME = /^(if|else|elif|for|foreach|while|do|switch|case|catch|try|finally|return|throw|new|await|yield|with|unless|until|loop|match|when|sizeof|typeof|delete|assert|print|echo)$/;
/** Words before a name that only a modifier, an annotation or a built-in type can be: they do not count towards the two words a return type may take. */
const TYPE_WORDS = new RegExp(
  String.raw`^(?:@[\w.]+|${MODIFIER_WORDS}|const|constexpr|consteval|unsigned|signed|long|short|struct|enum|union|volatile|register|synchronized|native|transient|strictfp|explicit|friend|mutable|template|void|int|char|bool|boolean|float|double|byte|auto|get|set|required|convenience|mutating|operator|suspend|tailrec|fileprivate|readonly)$`,
);
/** One word of a return type: `int`, `Map<K, V>`, `std::string&`, `char*`, `int[]`, `Task<T>?`, `<T>`, `@Override`. */
const TYPE_TOKEN = /^[*&]*[A-Za-z_$][\w$]*(?:(?:::|\.)[A-Za-z_$~][\w$]*)*(?:<.*>)?(?:\[\])*[*&?]*$|^<.*>$|^@[\w.]+$/;
/** Words of a sentence: a return type is never one of these, and a parameter is never one followed by more words. */
const PROSE_WORDS = /^(?:a|an|the|is|are|was|were|be|to|of|and|or|in|on|at|by|for|with|from|as|it|this|that|these|those|see|use|uses|set|sets|your|our|my|we|you|please|note|then|if|when|not|no)$/i;
const PROSE_IN_PARAMETER = /^(?:a|an|the|is|are|was|were|be|to|of|and|or|for|with|see|use|uses|your|our|my|please|note)$/i;
/** After a parameter list with the brace on the next line: nothing, or ` const`, ` throws IOException`. */
const SIGNATURE_END = /^(?:\s*(?:const|noexcept|override|final|throws\s+[\w$.]+(?:\s*,\s*[\w$.]+)*))*\s*$/;

/**
 * Names that are not repeated even as a name: the shape of a key or a token
 * (`sk_live_...`, `ghp_...`, `AKIA...`, a long hex string, or a long run of
 * letters and digits with digits in several places and about as many capitals
 * as small letters, which a name such as `Uint8ClampedArrayConstructor` is not).
 */
const CREDENTIAL = /^(?:(?:sk|pk|rk)_(?:live|test)_|gh[pousr]_|github_pat_|glpat|xox[abprs]|AKIA[0-9A-Z]{8}|ASIA[0-9A-Z]{8}|AIza[\w-]{16}|eyJ[\w-]{8}|npm_[A-Za-z0-9]{16}|hf_[A-Za-z0-9]{16})/;
function looksRandom(part: string): boolean {
  if (part.length < 20 || !/\d/.test(part)) return false;
  if (part.length >= 32 && /^[0-9a-f]+$/i.test(part)) return true;
  const digitRuns = part.match(/\d+/g)?.length ?? 0;
  if (!/[a-z]/.test(part)) return /^[A-Z0-9]+$/.test(part) && digitRuns >= 3;
  const capitals = part.replace(/[^A-Z]/g, '').length / part.replace(/[^A-Za-z]/g, '').length;
  return capitals >= 0.3 && capitals <= 0.8 && digitRuns >= 2;
}
export function credentialShaped(name: string): boolean {
  return name.split(/\.|::/).some((part) => CREDENTIAL.test(part) || looksRandom(part));
}

/** Where the parenthesis that opens at `open` closes on this line, or -1. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/**
 * `int main(`, `Foo::bar() const {`: the name, when the line reads as a
 * signature and not as a call (`setToken("x", {`, `describe('suite', () => {`)
 * or a sentence (`Uses the sandbox key ... (rotate monthly):`).
 */
function signatureName(path: string, text: string): string | null {
  if (!SIGNATURE_FILE.test(path)) return null;
  const signature = SIGNATURE.exec(text);
  if (!signature) return null;
  const name = signature[2] ?? '';
  const first = /^[A-Za-z_$][\w$]*/.exec(text)?.[0] ?? '';
  if (!name || NOT_A_NAME.test(first) || NOT_A_NAME.test(name.split(/\.|::/).pop() ?? '')) return null;
  // The words before the name: modifiers, then a return type of at most two words (`Map<K, V>` is one).
  const words: string[] = [];
  for (const word of (signature[1] ?? '').trim().split(/\s+/).filter(Boolean)) {
    const last = words.length - 1;
    const unclosed = last >= 0 ? (words[last]!.match(/</g)?.length ?? 0) - (words[last]!.match(/>/g)?.length ?? 0) : 0;
    if (unclosed > 0) words[last] += ` ${word}`;
    else words.push(word);
  }
  if (words.some((word) => !TYPE_TOKEN.test(word) || PROSE_WORDS.test(word))) return null;
  if (words.filter((word) => !TYPE_WORDS.test(word)).length > 2) return null;
  // The parameters: never a string, a callback or a statement, which is what a call carries; never a phrase.
  const open = signature[0].length - 1;
  const close = closingParen(text, open);
  const params = close < 0 ? text.slice(open + 1) : text.slice(open + 1, close);
  if (/["'`;]|=>|\bfunction\b/.test(params)) return null;
  for (const param of params.split(',')) {
    const parts = param.trim().split(/\s+/);
    if (parts.slice(0, -1).some((part) => PROSE_IN_PARAMETER.test(part))) return null;
  }
  // A parameter list that goes on below (`public Response handle(`): only after a return type.
  if (close < 0) return words.length > 0 && /[(,]$/.test(text) ? name : null;
  // What follows is a return type, `const`, `throws`, an initializer list: not `.then(...)` or `=> {`.
  const rest = text.slice(close + 1);
  if (/["'`;]|=>|^\s*[.[]/.test(rest)) return null;
  if (/\{$/.test(rest)) return name;
  // The brace on the next line: only after a return type, in a language written that way.
  return words.length > 0 && BRACE_BELOW_FILE.test(path) && SIGNATURE_END.test(rest) ? name : null;
}

/** Files that hold secrets by name alone, source code included. `auth.json` is Composer's beside `composer.json`: below the top it is often a page's or a translation's. */
const SECRET_NAME =
  /^auth\.json$|(^|\/)(\.env[^/]*|\.dev\.vars[^/]*|local\.settings\.json|\.npmrc|\.yarnrc\.yml|[._]netrc|\.pgpass|pgpass\.conf|\.pypirc|\.htpasswd|\.docker(cfg|configjson)|\.(docker|kube|aws)\/config(\.json)?|\.vscode\/sftp\.json|sftp-config\.json|kaggle\.json|rootkey\.csv|wp-config\.php|key(store)?\.properties|[^/]*\.(env|pem|key|p12|p8|ppk|pfx|jks|keystore|publishsettings)|[^/]*\.tf(vars|state)[^/]*|[^/]*(service[-_]?account|firebase-adminsdk)[^/]*\.json|[^/]*(secret|credential)[^/]*)$/i;
/** Names that say so of anything but source code: `prod.env.local`, `kubeconfig.yaml`, `passwords.prod.txt`, `id_rsa_work` but not `id_rsa.pub`, all below `secrets/` or `credentials/`. */
const SECRET_DATA = /(^|\/)([^/]*\.env\.[^/]+|[^/]*kubeconfig[^/]*|(password|([^/]*[-_.])?passwords)(\.[^/]+)?|id_(rsa|dsa|ecdsa|ed25519)(?![^/]*\.pub$)[^/]*|[^/]*(secret|credential)[^/]*\/.+)$/i;
const SOURCE_FILE = /\.([cm]?[jt]sx?|vue|svelte|astro|html|css|s[ac]ss|less|pyi?|rb|go|rs|java|kts?|scala|swift|dart|c|cc|cpp|h|hpp|mm?|cs|fs|php|exs?|erl|clj|lua|graphql|gql|proto|tf)$/i;

/** Whether a file's path (from the repository's root, with `/`) says it holds secrets: such a file is never sent, whatever the settings. */
export const secretFile = (path: string): boolean => SECRET_NAME.test(path) || (SECRET_DATA.test(path) && !SOURCE_FILE.test(path));

/**
 * What may be said about where in a file a change is: only the name of the
 * declaration git shows above it (`function alpha`, `def handle`, `handle()`),
 * never the rest of that line. git shows the nearest line above the change that
 * starts with a letter: in a docstring, a comment or a multi-line string that is
 * a sentence, which gives no name. In a file that is not source code the line can
 * be anything, such as `DATABASE_URL=postgres://app:secret@db`: nothing is said.
 * Nor is a name shaped like a key or a token.
 */
export function areaLabel(path: string, line: string): string | null {
  const text = line.trim();
  if (!text || !CODE_FILE.test(path) || NOT_AN_AREA.test(text)) return null;
  let kind = '';
  let name: string | null = null;
  const declared = DECLARED.exec(text);
  const bound = BOUND.exec(text);
  if (declared && DECLARED_REST.test(text.slice(declared[0].length))) [kind, name] = [`${declared[1]} `, declared[2] ?? null];
  else if (bound) [kind, name] = [`${bound[1]} `, bound[2] ?? null];
  else name = signatureName(path, text);
  if (!name || credentialShaped(name)) return null;
  return kind ? `${kind}${name}` : `${name}()`;
}

/**
 * Pull the "where in the file" hints out of a zero-context diff: git prints the
 * enclosing declaration after each hunk header (`@@ -1 +1 @@ function foo() {`),
 * and only its name is kept (see areaLabel).
 */
export function parseHunkAreas(diff: string, maxAreas: number, maxLength: number): Map<string, string[]> {
  const areas = new Map<string, string[]>();
  for (const [file, hunks] of parseHunks(diff, maxAreas, maxLength)) if (hunks.areas.length) areas.set(file, hunks.areas);
  return areas;
}

/** Where a file differs from the base: the hints above, and the changed lines on each side (1-based, inclusive). */
export interface FileHunks {
  areas: string[];
  /** Lines of the base version that were changed or removed. */
  oldRanges: [number, number][];
  /** Lines of the current version that are new or changed; for a pure deletion, the line it happened at. */
  newRanges: [number, number][];
  /** Those of `newRanges` that replace nothing. */
  added: [number, number][];
}

export function parseHunks(diff: string, maxAreas: number, maxLength: number): Map<string, FileHunks> {
  const files = new Map<string, FileHunks>();
  let file: string | null = null;
  let inHeader = false;
  const name = (raw: string) => raw.replace(/\t$/, '').replace(/^"(.*)"$/, '$1');
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = null;
      inHeader = true;
    } else if (inHeader && (line.startsWith('--- a/') || line.startsWith('+++ b/'))) {
      file = name(line.slice(6));
    } else if (line.startsWith('@@')) {
      inHeader = false;
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
      if (!file || !header) continue;
      let hunks = files.get(file);
      if (!hunks) files.set(file, (hunks = { areas: [], oldRanges: [], newRanges: [], added: [] }));
      const [oldStart, oldCount, newStart, newCount] = [Number(header[1]), Number(header[2] ?? 1), Number(header[3]), Number(header[4] ?? 1)];
      if (oldCount > 0) hunks.oldRanges.push([oldStart, oldStart + oldCount - 1]);
      if (newCount > 0) hunks.newRanges.push([newStart, newStart + newCount - 1]);
      if (oldCount === 0) hunks.added.push([newStart, newStart + newCount - 1]);
      if (newCount === 0) hunks.newRanges.push([Math.max(1, newStart), Math.max(1, newStart)]);
      const area = areaLabel(file, header[5] ?? '')?.slice(0, maxLength);
      if (area && hunks.areas.length < maxAreas && !hunks.areas.includes(area)) hunks.areas.push(area);
    }
  }
  return files;
}

/** How many files one `git diff` is asked about: its output has a limit, and one that fails takes only these with it. */
const MAX_FILES_PER_DIFF = 200;

/** The last files read at a commit named by its hash, which never change: every edit and every end of a turn looks at the same ones (#325). */
const textsAt = new Map<string, Promise<string | null>>();
const MAX_TEXTS_AT = 200;
const MAX_TEXT_KEPT = 100_000;

/** The text of a file as it is in a commit; null when it does not exist there or is too large to matter. */
export function fileAt(root: string, commit: string, path: string): Promise<string | null> {
  const key = `${root}|${commit}|${path}`;
  const known = textsAt.get(key);
  if (known) return known;
  // Not `git show`: of a name with `[` or `*` that is not there it answers with nothing, and no error.
  const text = tryGit(root, ['cat-file', 'blob', `${commit}:${path}`]);
  if (!/^[0-9a-f]{40,}$/.test(commit)) return text;
  keepText(key, text);
  // Not there, or not known here yet: a fetch may change that.
  void text.then((found) => (found === null || found.length > MAX_TEXT_KEPT) && textsAt.delete(key));
  return text;
}
function keepText(key: string, text: Promise<string | null>): void {
  // Read again, it is the last to go.
  textsAt.delete(key);
  textsAt.set(key, text);
  if (textsAt.size > MAX_TEXTS_AT) textsAt.delete(textsAt.keys().next().value as string);
}
/** What `fileAt` would find, from who has read it: null when that commit, named by its hash, is here and does not have the file. */
export function knownAt(root: string, commit: string, path: string, text: string | null): void {
  if (text === null || text.length <= MAX_TEXT_KEPT) keepText(`${root}|${commit}|${path}`, Promise.resolve(text));
}

/** Files that .gitattributes gives a filter, by `root|path`. shortcut: asked once each, a filter added later counts from the daemon's next start. */
const filtered = new Map<string, Promise<boolean>>();

/**
 * `fileAt` as a checkout writes it, to compare with files on disk: through the filter git runs on it, a program this
 * machine's git configuration names. Only of a filter that keeps the lines: behind one that does not (LFS,
 * encryption) git merges what it stores, where any two changes conflict, and so they must here.
 */
export async function checkedOutAt(root: string, commit: string, path: string): Promise<string | null> {
  const key = `${root}|${path}`;
  let filter = filtered.get(key);
  if (!filter) filtered.set(key, (filter = withFilter(root, [path]).then((found) => found?.length !== 0)));
  const [stored, hasFilter] = await Promise.all([fileAt(root, commit, path), filter]);
  if (stored === null || !hasFilter) return stored;
  const written = await tryGit(root, ['cat-file', '--filters', `${commit}:${path}`]);
  return written?.split('\n').length === stored.split('\n').length ? written.replace(/\r\n/g, '\n') : stored;
}

/**
 * Of these files, those with a git filter: it keeps them in another form than on disk (encrypted, in LFS, without something it takes out).
 * The filter is not run to see whether it changes this one. git reads the attributes from the index too, where a sparse checkout has none on disk.
 * Null when git does not say. While it writes the files, as at a switch of branch, those on disk are of two branches: the index, still as it was, is asked as well.
 */
export async function withFilter(root: string, paths: string[]): Promise<string[] | null> {
  if (!paths.length) return [];
  const ask = async (...where: string[]): Promise<string[] | null> => {
    const { code, stdout } = await gitResult(root, ['check-attr', '-z', '--stdin', ...where, 'filter'], { input: paths.map((path) => `${path}\0`).join('') });
    const said = stdout.split('\0');
    return code ? null : paths.filter((_, i) => !/^un(set|specified)$/.test(said[3 * i + 2] ?? ''));
  };
  const found = await ask();
  if (!existsSync(join(findRepo(root)?.gitDir ?? root, 'index.lock'))) return found;
  const before = await ask('--cached');
  return found && before && [...found, ...before];
}

const filtersOf = askTogether(withFilter);
/** Whether git has a filter for `path`, asked for all who ask at once; null when git does not say. */
export const hasFilter = async (root: string, path: string): Promise<boolean | null> => (await filtersOf(root, path))?.includes(path) ?? null;

/** The state of the .gitattributes that count for these files: while it stays, so does what git says of them. */
export function attributesOf(root: string, paths: string[]): string {
  const folders = new Set(paths.flatMap((path) => path.split('/').map((_, i, parts) => parts.slice(0, i).join('/'))));
  return [...folders].map((folder) => {
    try {
      const stat = lstatSync(join(root, folder, '.gitattributes'), { throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.ctimeMs}:${stat.size}` : '';
    } catch {
      return ''; // A folder that may not be read: git reads none there either.
    }
  }).join('|');
}

/** What .gitattributes says of merging a file and of who writes it, by `root|path`, for as long as those that count for it are as they were (`state`). */
const mergeAttributes = new Map<string, { state: string; values: Promise<string[]> }>();

const attributes = (root: string, path: string): Promise<string[]> => {
  const state = attributesOf(root, [path]);
  const key = `${root}|${path}`;
  let known = mergeAttributes.get(key);
  if (known?.state !== state) mergeAttributes.set(key, (known = { state, values: tryGit(root, ['check-attr', '-z', 'merge', 'linguist-generated', '--', path]).then((out) => out?.split('\0') ?? []) }));
  return known.values;
};

/** The `merge` attribute of a file: `union`, `unset` (`-merge` and `binary`: git merges no line of it), `unspecified`, or a driver's name. */
export const mergeAttribute = async (root: string, path: string): Promise<string> => (await attributes(root, path))[2] ?? '';

/** Whether a tool writes the file, as GitHub is told it (`linguist-generated`); undefined when nothing is said of it. */
export async function generatedAttribute(root: string, path: string): Promise<boolean | undefined> {
  const value = (await attributes(root, path))[5] ?? '';
  return /^(set|true)$/.test(value) ? true : /^(unset|false)$/.test(value) ? false : undefined;
}

/** The files that these `<commit>:<path>` name, null for one that is not there, by one git process. Null when it cannot be told. */
export async function filesAt(root: string, names: string[], env: Record<string, string> = {}): Promise<(string | null)[] | null> {
  if (!names.length) return [];
  const batch = await gitResult(root, ['cat-file', '--batch'], { input: names.map((name) => `${name}\n`).join(''), env });
  const out = Buffer.from(batch.stdout);
  const texts: (string | null)[] = [];
  for (let at = 0; batch.code === 0 && at < out.length; ) {
    const end = out.indexOf('\n', at);
    const header = out.toString('utf8', at, end);
    const size = / blob (\d+)$/.exec(header)?.[1];
    // Not UTF-8 (the sizes are then off), or not a file: nothing can be told.
    if (size === undefined && !header.endsWith(' missing')) return null;
    texts.push(size === undefined ? null : out.toString('utf8', end + 1, end + 1 + Number(size)));
    at = end + 1 + (size === undefined ? 0 : Number(size) + 1);
  }
  return texts.length === names.length ? texts : null;
}

/** `items`, once what `fileAt` finds of each in these commits is read ahead, many files by one git process: one for each takes minutes where git is slow (#365). */
export async function* readTogether<T extends { path: string }>(root: string, commits: string[], items: T[]): AsyncGenerator<T> {
  // As many as are kept, with room for what else is read meanwhile.
  const most = Math.floor(MAX_TEXTS_AT / (commits.length + 1));
  for (let at = 0; at < items.length; at += most) {
    const some = items.slice(at, at + most);
    const unread = some.filter(({ path }) => commits.some((commit) => !textsAt.has(`${root}|${commit}|${path}`)));
    const texts = await filesAt(root, unread.flatMap(({ path }) => commits.map((commit) => `${commit}:${path}`)));
    // Where that cannot be told, `fileAt` asks for one after the other. Nor beside a file that is not UTF-8: the end of it could pass for the start of the next.
    if (texts && !texts.some((text) => text?.includes('\ufffd'))) for (const { path } of unread) for (const commit of commits) knownAt(root, commit, path, texts.shift() as string | null);
    yield* some;
  }
}

/** What each of the newest `most` commits of `from..to` that touched `path` made of it, the oldest first; a merge counts as one step. None that is in the history of `older`. */
export async function fileSteps(root: string, from: string, to: string, path: string, most = 50, older: string | null = null): Promise<{ commit: string; before: string | null; after: string | null }[]> {
  const log = await tryGit(root, ['--literal-pathspecs', 'log', '--first-parent', '--reverse', '-n', String(most), '--format=%H', `${from}..${to}`, ...(older ? [`^${older}`] : []), '--', path]);
  const commits = (log ?? '').split('\n').filter(Boolean);
  if (!commits.length) return [];
  // The file is, before each of these commits, as the one listed before it left it.
  const texts = await filesAt(root, [`${commits[0]}^`, ...commits].map((commit) => `${commit}:${path}`));
  if (!texts) return [];
  return commits.map((commit, i) => ({ commit, before: texts[i] as string | null, after: texts[i + 1] as string | null }));
}

/**
 * Whether all that `newest`, a branch from `common`, did to `path` after its commit `landed` was written after `main` last changed any file of that branch.
 * If not, it may have been handed in too, and taken out by a review: that leaves no trace in the file on main.
 * shortcut: it goes by dates, so old lines committed again under a new one (git reset --soft) pass for new. Ask the forge if that is ever met.
 */
export async function writtenSince(root: string, common: string, main: string, newest: string, landed: string, path: string): Promise<boolean> {
  const files = splitNul(await tryGit(root, ['log', '--no-renames', '--name-only', '-z', '--format=', `${common}..${newest}`]));
  const last = await tryGit(root, ['--literal-pathspecs', 'log', '-1', '--first-parent', '--format=%ct', `${common}..${main}`, '--', ...new Set(files)]);
  // The author's date: a rebase or an amend changes the other one. No --first-parent: what a merge of another branch brought is older than the merge.
  const later = await tryGit(root, ['--literal-pathspecs', 'log', '--format=%at', `${landed}..${newest}`, '--', path]);
  return !!last && later !== null && later.split('\n').filter(Boolean).every((at) => Number(at) > Number(last));
}

/** The newest commits of `base..head`, the newest first, and which of them last changed each file, and when. Names cut to 12 digits, for the board. */
export async function branchCommits(root: string, base: string, head: string): Promise<{ commits: string[]; last: Map<string, { commit: string; at: number }> }> {
  // -c: a merge counts for the files it made different from both sides.
  const log = await tryGit(root, ['log', '--topo-order', '-n', String(LIMITS.maxCommits), '-c', '--no-renames', '--name-only', '--format=%x00%H %ct', `${base}..${head}`]);
  const commits: string[] = [];
  const last = new Map<string, { commit: string; at: number }>();
  for (const entry of splitNul(log)) {
    const [name = '', ...files] = entry.split('\n').filter(Boolean);
    const commit = name.slice(0, 12);
    commits.push(commit);
    for (const file of files) if (!last.has(file)) last.set(file, { commit, at: Number(name.split(' ')[1]) * 1000 });
  }
  return { commits, last };
}

/** The newest commits of main up to `fork`, named as in `branchCommits`. shortcut: a teammate who has not fetched for that long still has their merged work called unmerged, raise it if that is met. */
export async function commitsUpTo(root: string, fork: string): Promise<Set<string>> {
  return new Set((await tryGit(root, ['rev-list', '-n', '500', fork]))?.split('\n').map((commit) => commit.slice(0, 12)));
}

/**
 * The newest commits made on `branch` here, or on one it stands on in a stack, by their reflogs, that it still has or that an amend or a rebase replaced: full names, by those `branchCommits` gives.
 * The one that replaces another keeps its author's time. One moved to another branch leaves none here: it is a change there.
 * Not those that were only fetched: they are a teammate's work.
 * shortcut: of two made in the same second, one that was moved passes for replaced, compare what each changed if that is met.
 * shortcut: a lower branch that got commits since the stack was last moved onto it is not looked at, find it by its older entries if that is met.
 */
export async function commitsMade(root: string, branch: string, fork: string | null): Promise<Map<string, string>> {
  const own = `refs/heads/${branch}`;
  const log = async (...args: string[]) => (await tryGit(root, ['log', '-n', '500', ...args, '--'])) ?? '';
  const stack = (await log('--format=%D', '--decorate=full', '--decorate-refs=refs/heads/', `${fork}..${own}`)).match(/refs\/heads\/\S+?(?=, |$)/gm) ?? [own];
  const [times, made] = await Promise.all([log('--format=%at', own), log('-g', '--format=%H %at %gs', ...stack)]);
  const now = new Set(times.split('\n'));
  // A rebase that ends on the very commit it went onto had none to move.
  const entries = made.matchAll(/^(\w+) (\d+) (?:commit|rewritten during rebase$|(?:rebase|pull) .*\(finish\): .* onto (?!\1))/gm);
  return new Map([...entries].filter((entry) => now.has(entry[2] as string)).map(([, commit = '']) => [commit.slice(0, 12), commit]));
}

export async function headCommit(root: string): Promise<string | null> {
  return (await tryGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']))?.trim() || null;
}

/** Where each file differs from `base`; `complete` is false when git could not tell of some, which are then left out. */
export async function fileHunks(root: string, base: string, files: string[]): Promise<{ hunks: Map<string, FileHunks>; complete: boolean }> {
  const hunks = new Map<string, FileHunks>();
  let complete = true;
  for (let i = 0; i < files.length; i += MAX_FILES_PER_DIFF) {
    const diff = await tryGit(root, [
      'diff',
      '-U0',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      base,
      '--',
      ...files.slice(i, i + MAX_FILES_PER_DIFF),
    ]);
    if (diff === null) complete = false;
    else for (const [path, found] of parseHunks(diff, LIMITS.maxAreas, LIMITS.maxAreaLength)) hunks.set(path, found);
  }
  return { hunks, complete };
}

/** How many commits on this branch touched `path` after `commit`, or since `at` when that commit is not known here, as after a squash; null when git cannot tell. */
export async function commitsSince(root: string, commit: string, at: number, path: string): Promise<number | null> {
  const since = (range: string[]) => tryGit(root, ['rev-list', '--count', ...range, '--', path]);
  const count = ((commit && (await since([`${commit}..HEAD`]))) || (await since([`--max-age=${Math.floor(at / 1000)}`, 'HEAD'])))?.trim();
  return count && /^\d+$/.test(count) ? Number(count) : null;
}

/** One file's diff against a commit, whatever this developer's git settings; null when git cannot tell. */
export const fileDiff = (root: string, commit: string, path: string): Promise<string | null> => tryGit(root, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', commit, '--', path]);

/** The newest commit both `a` and `b` descend from, when both are known here. */
export async function commonBase(root: string, a: string, b: string): Promise<string | null> {
  if (a === b) return a;
  // Kept with the files: of two commits named by their hash it never changes, and every trial of every file asks for the same (#385).
  const key = `${root}|${a}...${b}`;
  const base = textsAt.get(key) ?? tryGit(root, ['merge-base', a, b]).then((out) => out?.trim() || null);
  if (/\|[0-9a-f]{40,}\.{3}[0-9a-f]{40,}$/.test(key)) keepText(key, base);
  // One that is not known here yet: a fetch may change that.
  void base.then((found) => found ?? textsAt.delete(key));
  return base;
}

/** What says that this is a partial clone, with what git left out of it and downloads once something reads it; empty in any other. */
export const leftOut = async (root: string): Promise<string> => (await gitResult(root, ['config', '--get-regexp', '^remote\\..*\\.(promisor|partialclonefilter)$'])).stdout;

/** The files that moved between two commits, as git pairs them in a merge: the new name of each by the old one. In a partial clone only what was not changed too, and nothing in one without its folders: git would download the rest to compare it. `to`: null for the working tree. `among`: these files only, and nothing when a command line cannot hold them. */
export async function movedBetween(root: string, from: string, to: string | null, among: string[] = []): Promise<Map<string, string>> {
  if (among.join(' ').length > MAX_PATHS_LENGTH) return new Map();
  const partial = await leftOut(root);
  // Of each: how alike the two are, the old name, the new one.
  const said = partial.includes('tree:') ? [] : splitNul(await tryGit(root, ['--literal-pathspecs', ...(to ? ['diff-tree', '-r'] : ['diff', '--no-ext-diff']), '-z', partial ? '-M100%' : '-M', '-l7000', '--no-rename-empty', '--diff-filter=R', '--name-status', from, ...(to ? [to] : []), '--', ...among]));
  return new Map(said.flatMap((_, i) => (i % 3 ? [] : [[said[i + 1], said[i + 2]] as [string, string]])));
}

/** The commit a ref or expression names; null when it names none. */
export async function resolveCommit(root: string, ref: string): Promise<string | null> {
  return (await tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))?.trim() || null;
}

/** `[major, minor]` of the git in use; null when it cannot be told in 3 seconds: a session that starts waits for it, and its hook has 8. */
export async function gitVersion(root: string): Promise<[number, number] | null> {
  const match = /(\d+)\.(\d+)/.exec((await gitResult(root, ['version'], { timeoutMs: 3_000 })).stdout);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** Whether a git is too old for `coop restack`: `merge-tree --merge-base` came with 2.40. */
export const tooOldGit = ([major, minor]: [number, number]): boolean => major < 2 || (major === 2 && minor < 40);

/** Whether this developer's git signs the commits it makes (`commit.gpgsign`). */
export async function signsCommits(root: string): Promise<boolean> {
  return (await tryGit(root, ['config', '--type=bool', '--get', 'commit.gpgsign']))?.trim() === 'true';
}

/** True when nothing is staged or changed in tracked files: what a merge into the working tree needs. */
export async function isClean(root: string): Promise<boolean> {
  // A submodule that is only behind is no work to commit, and a merge leaves it alone. A staged one is: status then hides that too, the second look does not.
  const status = await tryGit(root, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all']);
  return status !== null && status.trim() === '' && (await tryGit(root, ['diff', '--cached', '--quiet', '--ignore-submodules=none'])) !== null;
}

/**
 * The files whose uncommitted work keeps git from merging: those that a merge from `head` to `tree` writes, new ones that git does not track included.
 * One that is only deleted on disk does not, but git would put it back without a word. With a commit to make (`commits`), anything staged does too, whatever the merge writes.
 */
export async function inTheWay(root: string, head: string, tree: string, commits: boolean): Promise<string[]> {
  const written = new Set(splitNul(await tryGit(root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', head, tree])));
  // Each is two letters, for the index and for the disk, a space and the name. A submodule that is only behind is no work, see `isClean`.
  const status = splitNul(await tryGit(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all']));
  return status.filter((line) => written.has(line.slice(3)) || (commits && !/^[ ?]/.test(line))).map((line) => line.slice(3));
}

/** Commits made by coop itself (bases, never work) carry a fixed identity: they must not depend on the developer's git setup. */
const COOP_IDENTITY = {
  GIT_AUTHOR_NAME: 'coop',
  GIT_AUTHOR_EMAIL: 'coop@localhost',
  GIT_COMMITTER_NAME: 'coop',
  GIT_COMMITTER_EMAIL: 'coop@localhost',
};

/**
 * A commit whose tree is `parent`'s with some files replaced, written without
 * touching the working tree or the index. Null when git refuses.
 */
export async function commitWithFiles(root: string, parent: string, files: ReadonlyMap<string, string | null>, message: string, indexFile: string): Promise<string | null> {
  const env = { GIT_INDEX_FILE: indexFile };
  // Left by a git that was killed: this index is co-op's own, and nobody else would remove it.
  rmSync(`${indexFile}.lock`, { force: true });
  if ((await gitResult(root, ['read-tree', parent], { env })).code !== 0) return null;
  // First what does not exist in that version: a file may be where a folder was.
  for (const paths of commandLines([...files].flatMap(([path, text]) => (text === null ? [path] : [])))) {
    if ((await gitResult(root, ['update-index', '--force-remove', '--', ...paths], { env })).code !== 0) return null;
  }
  const texts = [...files].flatMap(([path, text]) => (text === null ? [] : [{ path, text }]));
  // An executable stays one; anything else is a plain file.
  const modes = new Map<string, string>();
  for (const paths of commandLines(texts.map(({ path }) => path))) {
    const listed = await tryGit(root, ['--literal-pathspecs', 'ls-tree', '-z', parent, '--', ...paths]);
    if (listed === null) return null;
    for (const line of splitNul(listed)) if (line.slice(7, 12) === 'blob ') modes.set(line.slice(line.indexOf('\t') + 1), line.slice(0, 6));
  }
  const entries: string[] = [];
  for await (const [{ path }, blob] of inTurn(texts, ({ text }) => gitResult(root, ['hash-object', '-w', '--stdin'], { input: text }))) {
    if (blob.code !== 0) return null;
    entries.push(`${modes.get(path) ?? '100644'},${blob.stdout.trim()},${path}`);
  }
  for (const some of commandLines(entries)) {
    if ((await gitResult(root, ['update-index', '--add', ...some.flatMap((entry) => ['--cacheinfo', entry])], { env })).code !== 0) return null;
  }
  // Without --missing-ok a partial clone downloads every file it left out.
  const tree = await gitResult(root, ['write-tree', '--missing-ok'], { env });
  if (tree.code !== 0) return null;
  // Fixed dates: the same parent and files always give the same commit.
  const commit = await gitResult(root, ['commit-tree', tree.stdout.trim(), '-p', parent, '-m', message], {
    env: { ...COOP_IDENTITY, GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' },
  });
  return commit.code === 0 ? commit.stdout.trim() : null;
}

/** Point a ref at a commit, or remove it when `commit` is null. */
export async function setRef(root: string, ref: string, commit: string | null): Promise<void> {
  await gitResult(root, commit ? ['update-ref', ref, commit] : ['update-ref', '-d', ref]);
}

/** Where two files differ, for a file git does not track: `before` and `after` are paths on disk. */
export async function hunksBetween(root: string, before: string, after: string): Promise<FileHunks | undefined> {
  // --no-index exits 1 when the files differ: that is the answer, not a failure.
  const diff = await gitResult(root, ['diff', '--no-index', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--', before, after]);
  if (diff.code !== 0 && diff.code !== 1) return undefined;
  return [...parseHunks(diff.stdout, LIMITS.maxAreas, LIMITS.maxAreaLength).values()][0] ?? { areas: [], oldRanges: [], newRanges: [], added: [] };
}

/**
 * The working tree against a commit, as `git diff` prints it, leaving `without` out; `stat` for the summary only.
 * Null when git cannot tell.
 */
export async function treeDiff(root: string, commit: string, without: string[], stat: boolean): Promise<string | null> {
  const diff = await gitResult(root, ['diff', '--no-color', '--no-ext-diff', ...(stat ? ['--stat'] : []), commit, '--', '.', ...without.map((path) => `:(exclude,literal)${path}`)]);
  return diff.code === 0 ? diff.stdout : null;
}

/** The difference between two files on disk, printed as a change to `path`; empty when they are alike. */
export async function diffBetween(root: string, before: string, after: string, path: string): Promise<string> {
  const diff = await gitResult(root, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', before, after]);
  if (diff.code !== 1) return '';
  const at = diff.stdout.indexOf('\n@@');
  return at < 0 ? '' : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}${diff.stdout.slice(at)}`;
}
