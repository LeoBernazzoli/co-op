/**
 * A trial merge: would this checkout's version of a file and a teammate's
 * unmerged version of it merge, and if not, where? It is what git itself would
 * say at merge time, asked now, while both sides can still move.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TrialConflict {
  /** The lines of this checkout's file the conflict covers; null when they could not be placed. */
  lines: [number, number] | null;
  ours: string[];
  theirs: string[];
}

export interface Trial {
  conflicts: TrialConflict[];
  /** A conflict that is not about lines: one side deleted the file the other changed. */
  whole?: 'deleted-here' | 'deleted-there';
}

/** Longer than any marker a source file is likely to contain on its own. */
const MARKER = 15;
const OURS = `${'<'.repeat(MARKER)} `;
const SPLIT = '='.repeat(MARKER);
const THEIRS = `${'>'.repeat(MARKER)} `;
/** How far ahead a line the other side deleted is looked for, when following the merged text through this file. */
const LOOKAHEAD = 80;

/** The conflicts in `git merge-file` output, placed on the lines of `mine` where that can be told. */
export function parseMerged(merged: string, mine: string): TrialConflict[] {
  const own = mine.split('\n');
  const conflicts: TrialConflict[] = [];
  let side: 'none' | 'ours' | 'theirs' = 'none';
  let current: TrialConflict = { lines: null, ours: [], theirs: [] };
  // Where in this checkout's file the merged text has got to.
  let cursor = 0;

  const place = (block: string[]): [number, number] | null => {
    if (block.length === 0) return cursor > 0 ? [cursor, cursor] : [1, 1];
    for (let at = cursor; at + block.length <= own.length; at++) {
      if (block.every((line, i) => own[at + i] === line)) {
        cursor = at + block.length;
        return [at + 1, at + block.length];
      }
    }
    return null;
  };

  for (const line of merged.split('\n')) {
    if (side === 'none' && line.startsWith(OURS)) {
      side = 'ours';
      current = { lines: null, ours: [], theirs: [] };
    } else if (side === 'ours' && line === SPLIT) side = 'theirs';
    else if (side === 'theirs' && line.startsWith(THEIRS)) {
      current.lines = place(current.ours);
      conflicts.push(current);
      side = 'none';
    } else if (side === 'ours') current.ours.push(line);
    else if (side === 'theirs') current.theirs.push(line);
    else {
      // A merged line is one of this file's, in order, or one only the other side has.
      const ahead = own.slice(cursor, cursor + LOOKAHEAD).indexOf(line);
      if (ahead >= 0) cursor += ahead + 1;
    }
  }
  return conflicts;
}

/** `git merge-file` on three texts: how many conflicts, and the merged text (with markers where they are). */
export function mergeFile(mine: string, base: string, theirs: string): Promise<{ conflicts: number; merged: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'coop-merge-'));
  const files = ['mine', 'base', 'theirs'].map((name) => join(dir, name));
  [mine, base, theirs].forEach((text, i) => writeFileSync(files[i] as string, text, { mode: 0o600 }));
  return new Promise((resolve, reject) => {
    execFile('git', ['merge-file', '-p', `--marker-size=${MARKER}`, '-L', 'mine', '-L', 'base', '-L', 'theirs', ...files], { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      rmSync(dir, { recursive: true, force: true });
      // The exit status is the number of conflicts; anything else (a binary file, no git) is a failure.
      const status = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      if (status < 0 || status > 127) reject(new Error(`git merge-file failed (${String(error?.code)})`));
      else resolve({ conflicts: status, merged: stdout });
    });
  });
}

/**
 * `null` stands for "the file does not exist on that side": not yet at the
 * common base, deleted here, or deleted there.
 */
export async function trialMerge(mine: string | null, base: string | null, theirs: string | null): Promise<Trial> {
  // The same on both sides, or changed on one side only: nothing to merge.
  if (mine === theirs || mine === base || theirs === base) return { conflicts: [] };
  if (mine === null) return { conflicts: [], whole: 'deleted-here' };
  if (theirs === null) return { conflicts: [], whole: 'deleted-there' };
  const { conflicts, merged } = await mergeFile(mine, base ?? '', theirs);
  return { conflicts: conflicts === 0 ? [] : parseMerged(merged, mine) };
}
