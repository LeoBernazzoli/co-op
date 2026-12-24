import { accessSync, chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export interface FileWrite {
  file: string;
  /** null removes the file. */
  text: string | null;
  /** Omit for a working tree file, whose current permissions should survive. */
  mode?: number;
}

/** `linkSync`, or false on a disk without hard links (exFAT, some shared folders). */
function linked(from: string, to: string): boolean {
  try {
    linkSync(from, to);
    return true;
  } catch (error) {
    if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/**
 * Keep the originals until the last write (the stack record) succeeds. Each
 * replacement lives on the same filesystem as its destination. Undo needs no
 * copying, even if a write failed because the disk filled up.
 */
export function writeBatch(root: string, files: FileWrite[], log: (line: string) => void): void {
  const cleanup: ((rollback: boolean) => void)[] = [];
  const ensureDirectory = (dir: string, mode: number) => {
    if (lstatSync(dir, { throwIfNoEntry: false })) return;
    ensureDirectory(dirname(dir), mode);
    mkdirSync(dir, { mode });
    cleanup.push((rollback) => {
      if (rollback) rmdirSync(dir);
    });
  };
  const write = ({ file, text, mode }: FileWrite) => {
    const parent = dirname(file);
    if (text === null && !lstatSync(parent, { throwIfNoEntry: false })) return;
    ensureDirectory(parent, mode === undefined ? 0o777 : 0o700);
    const original = lstatSync(file, { throwIfNoEntry: false });
    if (text === null && !original) return;
    if (original) {
      if (!original.isFile()) throw new Error('not a regular file');
      // rename alone would silently replace even a read-only file.
      if (!(original.mode & 0o222)) throw new Error('read-only file');
      accessSync(file, constants.W_OK);
    }
    const dir = mkdtempSync(join(parent, '.coop-'));
    const next = join(dir, 'next');
    const backup = join(dir, 'original');
    let installed = false;
    cleanup.push((rollback) => {
      if (rollback && installed) {
        // If restoration itself fails, leave the backup for manual recovery.
        if (original) renameSync(backup, file);
        else unlinkSync(file);
      }
      rmSync(dir, { recursive: true, force: true });
    });
    if (text === null) {
      // Moved aside, not unlinked: it comes back if a later write fails.
      renameSync(file, backup);
      installed = true;
      return;
    }
    writeFileSync(next, text, { mode: mode ?? 0o666, flag: 'wx' });
    if (original) {
      if (mode === undefined) chmodSync(next, original.mode & 0o777);
      if (!linked(file, backup)) copyFileSync(file, backup);
      renameSync(next, file);
    } else {
      if (!linked(next, file)) {
        // A link never replaces a file that has just appeared; a rename does.
        if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('a file has just appeared there');
        renameSync(next, file);
      }
    }
    installed = true;
  };

  const finish = (rollback: boolean) => {
    const errors: string[] = [];
    for (const action of cleanup.reverse()) {
      try {
        action(rollback);
      } catch (error) {
        errors.push(String(error));
      }
    }
    return errors;
  };
  for (const change of files) {
    try {
      write(change);
    } catch (error) {
      const errors = finish(true);
      const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      const retry = reason === 'ENOSPC' ? 'Free some disk space and try again.' : 'Check the path and permissions, then try again.';
      const recovery = errors.length ? `Could not restore all files: ${errors.join(', ')}` : retry;
      throw new Error(`could not write ${relative(root, change.file)} (${reason}). ${recovery}`);
    }
  }
  for (const error of finish(false)) log(`could not remove temporary files: ${error}`);
}
