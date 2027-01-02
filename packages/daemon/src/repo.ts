import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface Repo {
  /** Real path of the working tree root. */
  root: string;
  /** Real path of this checkout's git directory (worktrees have their own). */
  gitDir: string;
}

/** Real path of `path`, even when it does not exist yet (a file about to be created). `real`: realpathSync.native gives names in the case they have on disk. */
export function realPath(path: string, real: (path: string) => string = realpathSync): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(real(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** Find the git checkout containing `start` (a file or a directory) without spawning git. */
export function findRepo(start: string): Repo | null {
  let dir = realPath(start);
  for (;;) {
    const dotGit = join(dir, '.git');
    try {
      const stat = statSync(dotGit);
      // Without a HEAD it is no repository to git either: an empty `.git` in `/tmp` took all that is below it (#1105). The link that HEAD was once may point to nothing.
      if (stat.isDirectory()) {
        lstatSync(join(dotGit, 'HEAD'));
        return { root: dir, gitDir: dotGit };
      }
      if (stat.isFile()) {
        // Worktrees and submodules: `.git` is a file pointing at the real git directory.
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
        if (match?.[1]) {
          const gitDir = resolve(dir, match[1]);
          // The main clone was moved or removed: co-op's files would make its folder again.
          return existsSync(gitDir) ? { root: dir, gitDir } : null;
        }
      }
    } catch {
      // Not here: keep climbing.
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Repo-relative POSIX path of `file`, spelled as given, or null when it is outside the working tree or inside `.git`. */
export function repoRelative(repo: Repo, file: string, real = realpathSync as (path: string) => string): string | null {
  const from = (real: (path: string) => string) => relative(realPath(repo.root, real), realPath(file, real));
  const outside = (rel: string) => !rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  let rel = from(real);
  if (outside(rel)) {
    // On a Mac and on Windows the checkout's own folder opens under many names too (`myapp` for `MyApp`, an accent in one character or two).
    const onDisk = from(realpathSync.native);
    if (outside(onDisk)) return null;
    rel = realPath(file, real).split(sep).slice(-onDisk.split(sep).length).join(sep);
  }
  const posix = sep === '/' ? rel : rel.split(sep).join('/');
  if (posix === '.git' || posix.startsWith('.git/')) return null;
  return posix;
}

/** A path spelled as git does: with `/` also on Windows, and on a Mac with an accent as part of its letter, which the disk can have as a character of its own. */
export const asGit = (path: string, platform: string = process.platform): string =>
  platform === 'win32' ? path.replaceAll('\\', '/') : platform === 'darwin' ? path.normalize('NFC') : path;

/** `repoRelative` with the name the file has on disk: on a Mac and on Windows many names open one file. */
export function nameOnDisk(repo: Repo, file: string): string | null {
  const path = repoRelative(repo, file, realpathSync.native);
  return path && asGit(path);
}

/** Where this checkout really is, in one spelling: what its state files are marked with, since a copied folder brings them along. */
export const placeOf = (repo: Repo): string => realpathSync.native(repo.root);

export const stateDir = (repo: Repo): string => join(repo.gitDir, 'coop');
export const statePath = (repo: Repo): string => join(stateDir(repo), 'daemon.json');
export const lockPath = (repo: Repo): string => join(stateDir(repo), 'daemon.lock');
export const logPath = (repo: Repo): string => join(stateDir(repo), 'daemon.log');
export const clientIdPath = (repo: Repo): string => join(stateDir(repo), 'client-id');
/** There since `coop stop`: hooks start no daemon until a session or a command does. */
export const stoppedPath = (repo: Repo): string => join(stateDir(repo), 'stopped');
export const clientPlacePath = (repo: Repo): string => join(stateDir(repo), 'client-place');

/** The folder of co-op's own files, for the owner only, as are the files an older version left readable by others. */
export function makeStateDir(repo: Repo): void {
  mkdirSync(stateDir(repo), { recursive: true, mode: 0o700 });
  // There it can only make a file read-only, and a virus scanner held this very call for four seconds.
  if (process.platform === 'win32') return;
  for (const [path, mode] of [[stateDir(repo), 0o700], [logPath(repo), 0o600], [clientIdPath(repo), 0o600], [clientPlacePath(repo), 0o600]] as const) {
    try {
      chmodSync(path, mode);
    } catch {
      // Not there yet, or not ours to change.
    }
  }
}
