/**
 * A trial merge: would this checkout's version of a file and a teammate's
 * unmerged version of it merge, and if not, where? It is what git itself would
 * say at merge time, asked now, while both sides can still move.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGit } from './git.ts';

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
  /** The result, when both sides changed the file and it merges. */
  merged?: string;
}

/** Longer than any marker a source file is likely to contain on its own. */
const MARKER = 15;
const OURS = `${'<'.repeat(MARKER)} `;
const SPLIT = '='.repeat(MARKER);
const THEIRS = `${'>'.repeat(MARKER)} `;

/** Where each line that a text has once is. */
const onceIn = (lines: string[]): Map<string, number> => {
  const [first, twice] = [new Map<string, number>(), new Set<string>()];
  for (const [at, line] of lines.entries()) first.has(line) ? twice.add(line) : first.set(line, at);
  for (const line of twice) first.delete(line);
  return first;
};

/** The longest rising run in `places`, some left out: of the lines both texts have once, those that neither side moved. */
function inOrder(places: number[]): Set<number> {
  const before: (number | undefined)[] = [];
  /** For each length, where the run of that length with the lowest end ends. */
  const ends: number[] = [];
  for (const [i, place] of places.entries()) {
    let [low, high] = [0, ends.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((places[ends[middle] as number] as number) < place) low = middle + 1;
      else high = middle;
    }
    before[i] = ends[low - 1];
    ends[low] = i;
  }
  const kept = new Set<number>();
  for (let i = ends.at(-1); i !== undefined; i = before[i]) kept.add(places[i] as number);
  return kept;
}

/** The conflicts in `git merge-file` output, placed on the lines of `mine` where that can be told. */
export function parseMerged(merged: string, mine: string): TrialConflict[] {
  const [own, lines] = [mine.split('\n'), merged.split('\n')];
  const [here, there] = [onceIn(own), onceIn(lines)];
  const unmoved = inOrder([...there.keys()].flatMap((line) => here.get(line) ?? []));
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

  for (const line of lines) {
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
    else if (own[cursor] === line) cursor++;
    else {
      // A merged line is one of this file's, in order, or one only the other side has. A `}` does not tell which: a line that both have once does (#308).
      const at = there.has(line) ? here.get(line) : undefined;
      if (at !== undefined && at >= cursor && unmoved.has(at)) cursor = at + 1;
    }
  }
  return conflicts;
}

/** How a text ends its lines: every line with CRLF, every line with LF, or a mix (no line end at all counts as either). */
export function lineEnds(text: string): 'crlf' | 'lf' | 'mixed' | 'none' {
  const lf = (text.match(/\n/g) ?? []).length;
  if (lf === 0) return 'none';
  const crlf = (text.match(/\r\n/g) ?? []).length;
  return crlf === lf ? 'crlf' : crlf === 0 ? 'lf' : 'mixed';
}

/**
 * The texts with their line ends made alike, and how to give a result back in `mine`'s.
 *
 * On Windows git checks files out with CRLF by default (`core.autocrlf`), while what
 * git stores, and a teammate's checkout on another system, has LF. Compared as they
 * are, every line differs and every merge conflicts. Texts that each end their lines
 * one way are compared with LF; a text that mixes both is left as it is, with the others.
 */
function alike(texts: (string | null)[], mine: string | null): { texts: (string | null)[]; back: (text: string) => string } {
  const kinds = texts.map((text) => (text === null ? 'none' : lineEnds(text)));
  const asIs = { texts, back: (text: string) => text };
  if (!kinds.includes('crlf') || kinds.includes('mixed')) return asIs;
  const toLf = (text: string) => text.replace(/\r\n/g, '\n');
  return {
    texts: texts.map((text) => (text === null ? null : toLf(text))),
    back: mine !== null && lineEnds(mine) === 'crlf' ? (text: string) => text.replace(/\n/g, '\r\n') : (text: string) => text,
  };
}

/**
 * `git merge-file` on three texts: how many conflicts, and the merged text (with markers where they are),
 * ending its lines as `mine` does. `flags`: null for a file git merges no line of, where two changes are one conflict.
 */
export async function mergeFile(mine: string, base: string, theirs: string, flags: string[] | null = []): Promise<{ conflicts: number; merged: string }> {
  const same = alike([mine, base, theirs], mine);
  const [a, b, c] = same.texts as [string, string, string];
  if (!flags && a !== b && c !== b && a !== c) return { conflicts: 1, merged: mine };
  const { conflicts, merged } = await mergeTexts(a, b, c, flags ?? []);
  return { conflicts, merged: same.back(merged) };
}

/** Folders of merges under way: they hold teammates' unmerged code, so none outlives the daemon (#177). */
const underWay = new Set<string>();
process.on('exit', () => {
  for (const dir of underWay) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows a folder that git still reads cannot go.
    }
  }
});

/** As `git merge` aligns two texts; its own default is another. git before 2.44 cannot be told, and is asked without from then on. */
let aligned = ['--diff-algorithm=histogram'];

function mergeTexts(mine: string, base: string, theirs: string, flags: string[] = []): Promise<{ conflicts: number; merged: string }> {
  // The one of the session that started the daemon may have been deleted since.
  mkdirSync(tmpdir(), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'coop-merge-'));
  underWay.add(dir);
  const files = ['mine', 'base', 'theirs'].map((name) => join(dir, name));
  [mine, base, theirs].forEach((text, i) => writeFileSync(files[i] as string, text, { mode: 0o600 }));
  return new Promise((resolve, reject) => {
    const merge = (how: string[]): void => runGit(['-c', 'merge.conflictStyle=merge', 'merge-file', '-p', ...how, ...flags, `--marker-size=${MARKER}`, '-L', 'mine', '-L', 'base', '-L', 'theirs', ...files], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error?.code === 129 && how.length) return merge((aligned = []));
      rmSync(dir, { recursive: true, force: true });
      underWay.delete(dir);
      // The exit status is the number of conflicts; anything else (a binary file, no git) is a failure.
      const status = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      if (status < 0 || status > 127) reject(new Error(`git merge-file failed (${String(error?.code)})`));
      else resolve({ conflicts: status, merged: stdout });
    });
    merge(aligned);
  });
}

/**
 * `null` stands for "the file does not exist on that side": not yet at the
 * common base, deleted here, or deleted there. `driver`: what .gitattributes says of merging the file.
 */
export async function trialMerge(mine: string | null, base: string | null, theirs: string | null, driver = ''): Promise<Trial> {
  // Only conflicts are counted here, nothing is written: every CR goes, even from a text that mixes
  // both line ends, as the file an Edit with `\n` in it is about to make of a CRLF one does.
  if ([mine, base, theirs].some((text) => text?.includes('\r\n'))) {
    [mine, base, theirs] = [mine, base, theirs].map((text) => text?.replace(/\r\n/g, '\n') ?? null) as [string | null, string | null, string | null];
  }
  // The same on both sides, or changed on one side only: nothing to merge.
  if (mine === theirs || mine === base || theirs === base) return { conflicts: [] };
  if (mine === null) return { conflicts: [], whole: 'deleted-here' };
  if (theirs === null) return { conflicts: [], whole: 'deleted-there' };
  if (driver === 'unset' || driver === 'binary') {
    // git merges no line of it: all of it is the conflict.
    const [ours, other] = [mine, theirs].map((text) => text.replace(/\n$/, '').split('\n')) as [string[], string[]];
    return { conflicts: [{ lines: [1, ours.length], ours, theirs: other }] };
  }
  const { conflicts, merged } = await mergeTexts(mine, base ?? '', theirs, driver === 'union' ? ['--union'] : []);
  return conflicts === 0 ? { conflicts: [], merged } : { conflicts: parseMerged(merged, mine) };
}

/**
 * How the two sides collide, which decides what can be done about it:
 * - `apart`: both only added lines, at the same place. Moving one addition a line away merges.
 * - `theirs`: this side only adds; the other side rewrote the lines it adds next to.
 * - `mine`: this side changes or removes lines the other side changed too, or added next to.
 *   No placement of such a change merges: one has to be made on top of the other.
 */
export type Collision = 'apart' | 'theirs' | 'mine';

/** Whether every line of `base` that is not blank is still in `side`, in order. */
function keeps(side: string[], base: string[]): boolean {
  let at = 0;
  for (const line of base) {
    if (!line.trim()) continue;
    at = side.indexOf(line, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

/** The strongest kind of collision among the conflicts of a merge with `git merge-file --diff3` markers. */
export function parseCollision(merged: string): Collision {
  const BASE = `${'|'.repeat(MARKER)} `;
  let found: Collision = 'apart';
  let side: 'none' | 'ours' | 'base' | 'theirs' = 'none';
  let ours: string[] = [];
  let base: string[] = [];
  let theirs: string[] = [];
  for (const line of merged.split('\n')) {
    if (side === 'none' && line.startsWith(OURS)) {
      side = 'ours';
      ours = [];
      base = [];
      theirs = [];
    } else if (side === 'ours' && line.startsWith(BASE)) side = 'base';
    else if (side === 'base' && line === SPLIT) side = 'theirs';
    else if (side === 'theirs' && line.startsWith(THEIRS)) {
      side = 'none';
      if (!keeps(ours, base)) return 'mine';
      if (!keeps(theirs, base)) found = 'theirs';
    } else if (side === 'ours') ours.push(line);
    else if (side === 'base') base.push(line);
    else if (side === 'theirs') theirs.push(line);
  }
  return found;
}

/** What one side did to the base lines of a conflict: line `from` and those after it became `lines`, then `added` came in at `end`. */
interface Change {
  /** The base's lines as this side has them, one for one. */
  lines: string[];
  end: number;
  added: string[];
}

/** Null for a change after which a line of the base is gone, stands elsewhere, or is indented otherwise: what it was next to matters. */
function changeOf(base: string[], side: string[]): Change | null {
  let from = 0;
  while (from < base.length && from < side.length && base[from] === side[from]) from++;
  let end = base.length;
  while (end > from && side.length - (base.length - end) > from && base[end - 1] === side[side.length - (base.length - end) - 1]) end--;
  const now = side.slice(from, side.length - (base.length - end));
  const [lines, added] = [now.slice(0, end - from), now.slice(end - from)];
  if (lines.length < end - from) return null;
  const indent = (line: string): number => (line.trim() ? line.search(/\S/) : -1);
  if (lines.some((line, i) => line !== base[from + i] && (base.includes(line) || indent(line) !== indent(base[from + i] as string)))) return null;
  if (added.some((line) => base.includes(line))) return null;
  return { lines: [...base.slice(0, from), ...lines, ...base.slice(end)], end, added };
}

/** The lines of a conflict with both changes in them, when these only touch; else null. */
function joinBlock(mine: string[], base: string[], theirs: string[]): string[] | null {
  const [a, b] = [changeOf(base, mine), changeOf(base, theirs)];
  if (!a || !b) return null;
  // One line, rewritten in two ways.
  if (base.some((line, i) => a.lines[i] !== line && b.lines[i] !== line && a.lines[i] !== b.lines[i])) return null;
  // The lengths too: nothing and one blank line join to the same text.
  const same = a.end === b.end && a.added.length === b.added.length && a.added.join('\n') === b.added.join('\n');
  // Two additions at one place, or one directly above a line the other side rewrote.
  if (!same && a.added.length && b.added.length && a.end === b.end) return null;
  const above = (one: Change, other: Change): boolean => one.added.length > 0 && one.end < base.length && other.lines[one.end] !== base[one.end];
  if (above(a, b) || above(b, a)) return null;
  const joined: string[] = [];
  for (let i = 0; i <= base.length; i++) {
    if (a.end === i) joined.push(...a.added);
    if (b.end === i && !same) joined.push(...b.added);
    if (i < base.length) joined.push((a.lines[i] !== base[i] ? a.lines[i] : b.lines[i]) as string);
  }
  return joined;
}

/**
 * The merge of a file git finds conflicts in, when in each of them the two changes only touch: a line rewritten
 * and lines added directly below it, neighbouring lines, a change both made and one more. `places`: the lines of
 * the result each of them takes. Null when any of them is more than that.
 */
export async function joinTouching(mine: string, base: string, theirs: string): Promise<{ text: string; places: [number, number][] } | null> {
  // Line ends changed on one side, or mixed: the lines cannot be compared. U+FFFD: not UTF-8, so not what the file has.
  if (lineEnds(mine) !== lineEnds(theirs) || lineEnds(mine) === 'mixed' || [mine, base, theirs].some((text) => /\uFFFD|^(<{15}|={15}|>{15}|\|{15})/m.test(text))) return null;
  const { merged } = await mergeFile(mine, base, theirs, ['--diff3']);
  const end = lineEnds(mine) === 'crlf' ? '\r\n' : '\n';
  const out: string[] = [];
  const places: [number, number][] = [];
  const block: string[][] = [];
  for (const line of merged.replace(/\r?\n$/, '').split(end)) {
    if (line.startsWith(OURS)) block.push([]);
    else if (block.length && (line.startsWith('|'.repeat(MARKER)) || line === SPLIT)) block.push([]);
    else if (block.length && line.startsWith(THEIRS)) {
      const joined = joinBlock(...(block.splice(0) as [string[], string[], string[]]));
      if (!joined) return null;
      places.push([out.length + 1, out.length + joined.length]);
      out.push(...joined);
    } else (block.at(-1) ?? out).push(line);
  }
  if (!places.length) return null;
  // Markers end every line: whether the last one does is merged on its own.
  const closed = (text: string): boolean => text.endsWith('\n');
  return { text: out.join(end) + ((closed(mine) === closed(base) ? closed(theirs) : closed(mine)) ? end : ''), places };
}

/** How `mine` and `theirs` collide, when they do not merge: see `Collision`. */
export async function collision(mine: string, base: string, theirs: string): Promise<Collision> {
  const [a, b, c] = [mine, base, theirs].map((text) => text.replace(/\r\n/g, '\n')) as [string, string, string];
  const { conflicts, merged } = await mergeTexts(a, b, c, ['--diff3']);
  // Lines that merge, in a file that does not: .gitattributes keeps git from merging it, wherever they are put.
  return conflicts ? parseCollision(merged) : 'mine';
}
