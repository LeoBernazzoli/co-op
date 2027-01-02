/**
 * A trial merge: would this checkout's version of a file and a teammate's
 * unmerged version of it merge, and if not, where? It is what git itself would
 * say at merge time, asked now, while both sides can still move.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS } from '@coop/protocol';
import { filesAt, gitResult, gitVersion, runGit } from './git.ts';

export interface TrialConflict {
  /** The lines of this checkout's file the conflict covers; null when they could not be placed. */
  lines: [number, number] | null;
  /** Set when these may be others: its lines are there more than once, with nothing around them that tells which. */
  guess?: true;
  ours: string[];
  theirs: string[];
  /** Set when it is there without the change made here: between main, as this branch has it, and their version (#385). */
  main?: true;
  /** The same of a version that was taken, whose it is (#400). */
  taken?: string;
}

export interface Trial {
  conflicts: TrialConflict[];
  /**
   * Which of these are there without what was changed here since `before`: when the other side merges `before` and keeps its own lines wherever that
   * conflicts, they are gone (#385). In a file where some then stay, only those that are apart from these for sure.
   */
  notMine?: (before: string) => Promise<TrialConflict[]>;
  /**
   * What this text, once edited to `next`, would conflict with beside these, and a base and another side that do not have these: git makes one
   * conflict of two that are within three lines, so their number does not tell (#408).
   */
  beside?: (next: string) => Promise<{ conflicts: TrialConflict[]; base: string | null; theirs: string }>;
  /** The same with what both changed alike, which is a change of theirs too (#425). None also where git cannot say. */
  alike?: Trial['beside'];
  /** Whose version has LF where git has CRLF, when the two would merge but for that (#1056). */
  ends?: 'mine' | 'theirs' | undefined;
  /** In how many places the two changes meet: git makes one conflict of two within three lines, and here they are two (#425). Always 1 without a base. */
  places?: () => Promise<number>;
  /** A conflict that is not about lines: one side deleted the file the other changed. */
  whole?: 'deleted-here' | 'deleted-there' | 'split';
  /** With `split`, a file that is gone on both sides: where this side and the other have it now, null for one that deleted it (#579). */
  split?: [string | null, string | null];
  /** The result, when both sides changed the file and it merges. */
  merged?: string;
  /** Set when git takes the file for one that a side moved: where the merge has it, and what each side has there. */
  moved?: { to: string; sides: string[] };
  /** Set when git was asked where the merge has the file: there, '' when it does not carry it over, or null when that was not known in time. */
  at?: string | null;
  /** Set when it merges only once a branch has merged main: git starts from where that one left it, though main has a part of it by now, squashed (#531). `unfetched`: mine, and the main that theirs starts from is not here. */
  behind?: 'mine' | 'unfetched' | 'theirs';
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
  /** Where each merged line is here, for one that both have once and neither side moved. */
  const known = lines.map((line) => (there.has(line) && unmoved.has(here.get(line) ?? -1) ? here.get(line) : undefined));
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

  for (const [i, line] of lines.entries()) {
    if (side === 'none' && line.startsWith(OURS)) {
      side = 'ours';
      current = { lines: null, ours: [], theirs: [] };
    } else if (side === 'ours' && line === SPLIT) side = 'theirs';
    else if (side === 'theirs' && line.startsWith(THEIRS)) {
      const { ours, theirs } = current;
      current.lines = place(ours);
      const above = known.slice(0, i - ours.length - theirs.length - 2).findLast(Number.isInteger) ?? -1;
      const around = own.slice(above + 1, known.slice(i + 1).find(Number.isInteger));
      if (ours.length && around.filter((_, at) => ours.every((line, j) => around[at + j] === line)).length > 1) current.guess = true;
      conflicts.push(current);
      side = 'none';
    } else if (side === 'ours') current.ours.push(line);
    else if (side === 'theirs') current.theirs.push(line);
    else if (own[cursor] === line) cursor++;
    // A merged line is one of this file's, in order, or one only the other side has. A `}` does not tell which: a line that both have once does (#308).
    else cursor = Math.max(cursor, (known[i] ?? -1) + 1);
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

/** Folders of merges and comparisons under way: they hold teammates' unmerged code, so none outlives the daemon (#177). */
const underWay = new Map<string, AbortController>();
process.on('exit', () => {
  // Twice: the write that git was in when it was killed can still end, and leave the folder there (#483).
  for (const wait of underWay.size ? [0, 50] : []) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    for (const [dir, git] of underWay) {
      try {
        // One that goes on writing there would make the folder again.
        git.abort();
        // On Windows it cannot go before git has ended, a moment later.
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // git still has it open.
      }
    }
  }
});

export const workFolder = (): string => {
  // The one of the session that started the daemon may have been deleted since.
  mkdirSync(tmpdir(), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'coop-merge-'));
  underWay.set(dir, new AbortController());
  return dir;
};
export const dropFolder = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true });
  underWay.delete(dir);
};

/** Those of a daemon that was killed, which no exit cleared. One of the last hour can be another checkout's, in use. */
export async function dropLeftFolders(): Promise<void> {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    if (!/^coop-(merge|delta)-\w{6}$/.test(name)) continue;
    const dir = join(tmpdir(), name);
    const made = await lstat(dir).catch(() => null);
    if (made && Date.now() - made.mtimeMs > 3_600_000) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** As `git merge` aligns two texts; its own default is another. git before 2.44 cannot be told, and is asked without from then on. */
let aligned = ['--diff-algorithm=histogram'];

function mergeTexts(mine: string, base: string, theirs: string, flags: string[] = []): Promise<{ conflicts: number; merged: string }> {
  const dir = workFolder();
  const files = ['mine', 'base', 'theirs'].map((name) => join(dir, name));
  [mine, base, theirs].forEach((text, i) => writeFileSync(files[i] as string, text, { mode: 0o600 }));
  return new Promise((resolve, reject) => {
    const merge = (how: string[]): void => runGit(['-c', 'merge.conflictStyle=merge', 'merge-file', '-p', ...how, ...flags, `--marker-size=${MARKER}`, '-L', 'mine', '-L', 'base', '-L', 'theirs', ...files], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error?.code === 129 && how.length) return merge((aligned = []));
      dropFolder(dir);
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
  // Nothing is written here. Where git stores LF, every CR goes: a checkout may have CRLF for it. Where it stores CRLF, a line that ends with LF is another one (#1056).
  const plain = (text: string): string => text.replace(/\r\n/g, '\n');
  const asStored = base?.includes('\r\n') ? (text: string): string => text : plain;
  [mine, base, theirs] = [mine, base, theirs].map((text) => (text === null ? null : asStored(text))) as [string | null, string | null, string | null];
  // The same on both sides, or changed on one side only: nothing to merge.
  if (mine === theirs || mine === base || theirs === base) return { conflicts: [] };
  if (mine === null) return { conflicts: [], whole: 'deleted-here' };
  if (theirs === null) return { conflicts: [], whole: 'deleted-there' };
  if (driver === 'unset' || driver === 'binary') {
    // git merges no line of it: all of it is the conflict.
    const [ours, other] = [mine, theirs].map((text) => text.replace(/\n$/, '').split('\n')) as [string[], string[]];
    return { conflicts: [{ lines: [1, ours.length], ours, theirs: other }] };
  }
  const { conflicts: count, merged } = await mergeTexts(mine, base ?? '', theirs, driver === 'union' ? ['--union'] : []);
  if (count === 0) return { conflicts: [], merged: plain(merged) };
  const conflicts = parseMerged(plain(merged), plain(mine));
  const notMine = async (text: string): Promise<TrialConflict[]> => {
    const before = asStored(text);
    if (before === base) return [];
    const [{ merged: kept }, { conflicts: between }] = await Promise.all([mergeTexts(before, base ?? '', theirs, ['--theirs']), trialMerge(before, base, theirs)]);
    const hers = (await trialMerge(mine, before, kept)).conflicts;
    // One that those two do not have is there for what was changed here, also when it is gone from `kept`: a line both had, changed here once more.
    const sides = ({ ours, theirs }: TrialConflict): string => JSON.stringify([ours, theirs]);
    const known = new Set(between.map(sides));
    // One with no line on this side is not placed for sure either.
    const at = ({ lines, guess, ours }: TrialConflict) => (guess || !ours.length ? null : lines);
    const apart = conflicts.filter((one) => known.has(sides(one)) && hers.every((her) => {
      const [a, b] = [at(one), at(her)];
      return a && b && (a[1] + 1 < b[0] || b[1] + 1 < a[0]);
    }));
    // One stays, and is none of these: git lined the texts up in another way, and which it was is not known.
    return hers.length && apart.length === conflicts.length ? [] : apart;
  };
  let kept: ReturnType<typeof mergeTexts> | undefined;
  const ours = (): ReturnType<typeof mergeTexts> => (kept ??= mergeTexts(mine, base ?? '', theirs, ['--ours']));
  const beside: Trial['beside'] = async (next) => {
    // On the base, not on this side's text: a line that `next` takes out again is no change to theirs. Where git cannot tell the two apart, the base stays.
    const { merged: rest } = await mergeTexts(base ?? '', mine, (await ours()).merged, ['--ours']);
    return { conflicts: (await trialMerge(next, base, rest)).conflicts, base, theirs: rest };
  };
  const alike: Trial['beside'] = async (next) => {
    if (!base) {
      // Both created the file, or filled an empty one, so each of its lines is a change of theirs: `next` adds a conflict where git's reaches beyond the lines of theirs that one had before (#425).
      const [was = [], now = []] = (await Promise.all([mine, next].map((text) => trialMerge(theirs, null, text)))).map((trial) => trial.conflicts);
      const span = ({ lines, ours }: TrialConflict): [number, number] => [(lines?.[0] ?? 0) - (ours.length ? 1 : 0), lines?.[1] ?? 0];
      const had = (one: TrialConflict): boolean => was.some((open) => span(open)[0] <= span(one)[0] && span(one)[1] <= span(open)[1]);
      return { conflicts: now.filter((one) => !had(one)).map((one) => ({ lines: null, ours: one.theirs, theirs: one.ours })), base, theirs };
    }
    const [{ merged: hers }, { merged: his }] = await Promise.all([ours(), mergeTexts(mine, base ?? '', theirs, ['--theirs'])]);
    // shortcut: a line both changed alike, right against one of these, counts as part of it, as for git; look at the lines alone if agents run into it.
    const { merged: below } = await mergeTexts(base ?? '', hers, his, ['--theirs']);
    // Where git lined the texts up in another way, that has lines of this side only, or this text does not merge on it: then nothing is known.
    const known = new Set(`${base ?? ''}\n${theirs}`.split('\n'));
    const sure = below.split('\n').every((line) => known.has(line)) && !(await trialMerge(mine, below, theirs)).conflicts.length;
    return { conflicts: sure ? (await trialMerge(next, below, theirs)).conflicts : [], base: below, theirs };
  };
  const places: Trial['places'] = async () => (await mergeTexts(mine, base ?? '', theirs, ['--diff3'])).conflicts;
  const [turned, other] = [mine, theirs].map((text) => lineEnds(text) === 'lf') as [boolean, boolean];
  const ends = lineEnds(base ?? '') === 'crlf' && turned !== other && !(await mergeTexts(plain(mine), plain(base ?? ''), plain(theirs))).conflicts ? (turned ? 'mine' : 'theirs') : undefined;
  return { conflicts, notMine, beside, alike, places, ends };
}

/**
 * How the two sides collide, which decides what can be done about it:
 * - `apart`: both only added lines, at the same place. Moving one addition a line away merges.
 * - `beside`: this side only adds, right against lines the other side rewrote, which it has as they do, or in or right against the place of lines the other side took out. Moving it a line away merges too.
 * - `theirs`: this side only adds, into or next to lines that the other side rewrote, or among lines it took out.
 * - `mine`: this side changes or removes lines the other side changed too, or added next to.
 *   No placement of such a change merges: one has to be made on top of the other.
 */
export type Collision = 'apart' | 'beside' | 'theirs' | 'mine';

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

/**
 * The strongest kind of collision among the conflicts of a merge with `git merge-file --diff3` markers. `gone`: the lines that the edit takes out
 * and the base does not have. `open`: whether this side's lines of one, with those right above and below them, were there before the edit.
 */
export function parseCollision(merged: string, gone: ReadonlySet<string> = new Set(), open: (lines: string[]) => boolean = () => false): Collision {
  const BASE = `${'|'.repeat(MARKER)} `;
  let found: Collision = 'apart';
  let side: 'none' | 'ours' | 'base' | 'theirs' = 'none';
  let ours: string[] = [];
  let base: string[] = [];
  let theirs: string[] = [];
  const lines = merged.split('\n');
  for (const [at, line] of lines.entries()) {
    if (side === 'none' && line.startsWith(OURS)) {
      side = 'ours';
      ours = [];
      base = [];
      theirs = [];
    } else if (side === 'ours' && line.startsWith(BASE)) side = 'base';
    else if (side === 'base' && line === SPLIT) side = 'theirs';
    else if (side === 'theirs' && line.startsWith(THEIRS)) {
      side = 'none';
      // One that the edit did not touch says nothing of where the edit can go (#425).
      const from = at - ours.length - base.length - theirs.length - 3;
      if (open([...lines.slice(Math.max(0, from - 1), from), ...ours, ...lines.slice(at + 1, at + 2)])) continue;
      const has = (block: string[]): boolean => ['', ...ours, ''].join('\n').includes(['', ...block, ''].join('\n'));
      // Their lines in one piece, and this side's around them: these can move (#424). Among theirs they are where they have to be.
      // Where they only took lines out, this side's can when it has none of those, or all in one piece: taken out here too, or rewritten, is the same text (#425).
      const around = theirs.some((line) => line.trim()) ? has(theirs) : has(base) || !base.some((line) => line.trim() && ours.includes(line));
      if ((!around && !keeps(ours, base)) || theirs.some((line) => gone.has(line))) return 'mine';
      // A line among those that both added alike is in lines of theirs too (#425).
      if (!around && (!keeps(theirs, base) || keeps(ours, theirs))) found = 'theirs';
      else if (found === 'apart' && !keeps(theirs, base)) found = 'beside';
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
  // A line that both added, next to one that a side then took out, reads as a rewriting there: joined, it would be in twice (#533).
  const times = (lines: string[], line: string): number => lines.filter((one) => one === line).length;
  if (joined.some((line) => times(joined, line) > Math.max(times(mine, line), times(theirs, line)))) return null;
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

/** How `mine` and `theirs` collide, when they do not merge: see `Collision`. `before`: `mine` without the edit that is tried. */
export async function collision(mine: string, base: string, theirs: string, before = ''): Promise<Collision> {
  const [a, b, c, was] = [mine, base, theirs, before].map((text) => text.replace(/\r\n/g, '\n')) as [string, string, string, string];
  const { conflicts, merged } = await mergeTexts(a, b, c, ['--diff3']);
  // Lines that merge, in a file that does not: .gitattributes keeps git from merging it, wherever they are put.
  // One of the base may be on their side because they only moved it.
  const now = new Set(`${a}\n${b}`.split('\n'));
  const gone = new Set(was.split('\n').filter((line) => line.trim() && !now.has(line)));
  const times = (text: string, lines: string[]): number => `\n${text}\n`.split(`\n${lines.join('\n')}\n`).length - 1;
  return conflicts ? parseCollision(merged, gone, (lines) => times(a, lines) > 0 && times(was, lines) >= times(a, lines)) : 'mine';
}

/** What a branch changed: the text of each file, null for one it deleted, on top of `parents`, commits that git has here. */
export interface Branch {
  parents: string[];
  files: Map<string, string | null>;
}

/** What git makes of two branches. */
export interface Together {
  /** Every file that either changed, as the merge has it: null when it is not there. */
  files: Map<string, string | null>;
  /** Where the merge has a file that one side changed or added and the other moved, alone or with its folder. */
  moved: Map<string, string>;
  conflicts: Set<string>;
  /** The files that both sides took away and git stops at, as in `Trial`. */
  split: Map<string, [string | null, string | null]>;
  /** What was merged. */
  ours: Branch['files'];
  theirs: Branch['files'];
}

/** `path` of either side as the merge has it, and where, with what each side has there, or where it was before one moved it (`from`); undefined when it is not there, or does not merge. */
export function inMerge({ files, moved, conflicts, ours, theirs }: Together, path: string): { at: string; from: string; text: string; sides: string[] } | undefined {
  const at = moved.get(path) ?? path;
  const from = [...moved].find(([, to]) => to === at)?.[0] ?? at;
  const text = files.get(at);
  return text == null || conflicts.has(at) ? undefined : { at, from, text, sides: [ours, theirs].map((side) => side.get(at) ?? side.get(from) ?? '') };
}

/**
 * Runs each `work` on so many `bytes` of text, in the order they came, once it fits in `most` with those that run, or alone: it takes many times
 * those bytes in memory. One on no more than a small file waits for nothing. By default as much together as the largest pair of files there is.
 */
export function byTurns(most = 2 * LIMITS.maxLockBytes): <T>(bytes: number, work: () => Promise<T>) => Promise<T> {
  let line = Promise.resolve();
  let running = 0;
  let ended = (): void => {};
  return async (bytes, work) => {
    if (bytes <= LIMITS.maxCodeBytes) return work();
    line = line.then(async () => {
      while (running && running + bytes > most) await new Promise<void>((next) => (ended = next));
      running += bytes;
    });
    await line;
    try {
      return await work();
    } finally {
      running -= bytes;
      ended();
    }
  };
}
const joinInTurn = byTurns();

/** The last merges of two branches, by what is in them: every edit asks for the same one more than once. shortcut: a setting of git changed since counts from the next change of a file. */
const joined = new Map<string, { bytes: number; asked: Promise<Together | undefined> }>();
const MAX_JOINED = 8;
/** Of the text merged in those that are kept, besides the last. */
const MAX_JOINED_BYTES = 24 * 1024 * 1024;

/**
 * Two branches with all they changed, merged by git itself (#297): what it takes for a file moved, and where a change to that file goes,
 * follow from every file of both and from the settings and attributes of this repository, and are not guessed. Nothing is written to the
 * repository: the commits are in a folder that goes with the merge. Undefined when git cannot say, as before 2.38.
 * `start`: what both are built on, when that is no commit of this repository: their `files` have each of its files too.
 */
export function mergeBranches(root: string, ours: Branch, theirs: Branch, start?: Branch): Promise<Together | undefined> {
  const hash = createHash('sha1').update(root);
  for (const { parents, files } of [ours, theirs, ...(start ? [start] : [])]) {
    hash.update(JSON.stringify([parents, files.size]));
    for (const [path, text] of files) hash.update(JSON.stringify([path, text?.length])).update(text ?? '');
  }
  const key = hash.digest('base64url');
  const bytes = [...ours.files.values(), ...theirs.files.values()].reduce((sum, text) => sum + (text?.length ?? 0), 0);
  const asked = joined.get(key)?.asked ?? joinInTurn(bytes, () => joinBranches(root, ours, theirs, start));
  joined.delete(key);
  let held = bytes;
  for (const [old, one] of [...joined].reverse()) if ((held += one.bytes) > MAX_JOINED_BYTES) joined.delete(old);
  joined.set(key, { bytes, asked });
  // One that failed, as on a full disk, may work the next time.
  asked.then((all) => all || joined.delete(key), () => joined.delete(key));
  if (joined.size > MAX_JOINED) joined.delete(joined.keys().next().value as string);
  return asked;
}

/** Where git keeps this checkout's own files, and its objects: asked once, since they stay there for as long as a daemon runs. */
const foldersOf = new Map<string, string[]>();
async function gitFolders(root: string): Promise<string[]> {
  const known = foldersOf.get(root) ?? (await gitResult(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-path', 'objects'])).stdout.split('\n');
  if (known[1]) foldersOf.set(root, known);
  return known;
}

/** Whether this is a git that `GIT_ATTR_SOURCE` makes crash in `merge-tree`: 2.41 and 2.42 (#772). Asked once. */
let crashes: Promise<boolean> | undefined;

async function joinBranches(root: string, ours: Branch, theirs: Branch, start?: Branch): Promise<Together | undefined> {
  const crlf = [...ours.files, ...theirs.files].filter(([, text]) => text?.includes('\r\n')).map(([path]) => `${ours.parents[0]}:${path}`);
  // On Windows a checkout has CRLF where git stores LF, unless it stores CRLF too.
  if (crlf.length && !(await filesAt(root, crlf))?.some((text) => text?.includes('\r\n'))) {
    [ours, theirs, start] = [ours, theirs, start].map((branch) => branch && { ...branch, files: new Map([...branch.files].map(([path, text]) => [path, text?.replace(/\r\n/g, '\n') ?? null])) }) as [Branch, Branch, Branch?];
  }
  if (start) [ours, theirs] = [ours, theirs].map((branch) => ({ ...branch, parents: [...branch.parents, 'refs/heads/start'] })) as [Branch, Branch];
  const dir = workFolder();
  const signal = underWay.get(dir)?.signal;
  try {
    const drivers = gitResult(root, ['config', '--name-only', '--get-regexp', '^merge\\..*\\.driver$']);
    const [gitDir = '', objects = ''] = await gitFolders(root);
    mkdirSync(join(dir, 'refs'));
    mkdirSync(join(dir, 'objects', 'info'), { recursive: true });
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/ours\n');
    writeFileSync(join(dir, 'objects', 'info', 'alternates'), `${objects}\n`);
    if (ours.parents[0]?.length === 64) writeFileSync(join(dir, 'config'), '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n');
    // A second merge, of the same files with a line more in each that the other side deleted, says where git put them.
    const mark = randomUUID();
    const marked: string[] = [];
    const withMark = (branch: Branch, other: Branch): Branch => ({ ...branch, files: new Map([...branch.files].map(([path, text]) => [path, text !== null && other.files.get(path) === null ? `${text}\n${mark} ${marked.push(path)};\n` : text])) });
    const [oursMarked, theirsMarked] = [withMark(ours, theirs), withMark(theirs, ours)];
    // As JSON a path is quoted as git reads it, or refused: a name from another machine is never a command.
    const commit = (name: string, { parents, files }: Branch): string =>
      `commit refs/heads/${name}\ncommitter coop <coop@localhost> 0 +0000\ndata 0\n${parents.map((parent, i) => `${i ? 'merge' : 'from'} ${parent}\n`).join('')}` +
      // First what is gone: a folder may be where a file was.
      [...files].filter(([, text]) => text === null).map(([path]) => `D ${JSON.stringify(path)}\n`).join('') +
      [...files].map(([path, text]) => (text === null ? '' : `M 100644 inline ${JSON.stringify(path)}\ndata ${Buffer.byteLength(text)}\n${text}\n`)).join('');
    const commits = { ...(start ? { start } : {}), ours, theirs, ...(marked.length ? { oursMarked, theirsMarked } : {}) };
    const written = await gitResult(root, ['-c', 'fastimport.unpackLimit=0', '-c', 'core.fsync=none', '-c', `core.hooksPath=${dir}`, 'fast-import', '--quiet'], { signal, env: { GIT_DIR: dir }, input: Object.entries(commits).map(([name, branch]) => commit(name, branch)).join('') });
    if (written.code !== 0) return undefined;
    // As in a trial of one file, no program of the developer's is run: neither a merge driver nor a hook.
    const asText = (await drivers).stdout.split('\n').filter(Boolean).map((name) => `--config-env=${name}=COOP_AS_TEXT`);
    const env = { GIT_OBJECT_DIRECTORY: join(dir, 'objects') };
    const hash = (name: string): string => readFileSync(join(dir, 'refs', 'heads', name), 'utf8').trim();
    crashes ??= gitVersion(root).then((version) => version?.[0] === 2 && (version[1] === 41 || version[1] === 42));
    // In that folder, since a driver's files are written to the current one. git has the attributes from the commit then, from 2.43 on.
    const there = { ...env, GIT_DIR: gitDir, ...((await crashes) ? {} : { GIT_ATTR_SOURCE: hash('ours') }), COOP_AS_TEXT: 'git merge-file --marker-size=%L %A %O %B' };
    const merge = async (...names: string[]): Promise<string[]> =>
      (await gitResult(root, ['-C', dir, '-c', 'merge.conflictStyle=merge', ...asText, 'merge-tree', '--write-tree', '-z', '--name-only', '--messages', ...names.map(hash)], { signal, env: there })).stdout.split('\0');
    const [[tree, ...said] = [], [treeMarked] = []] = await Promise.all([merge('ours', 'theirs'), ...(marked.length ? [merge('oursMarked', 'theirsMarked')] : [])]);
    if (!tree) return undefined;
    const end = said.indexOf('');
    const conflicts = new Set(said.slice(0, end));
    const moved = new Map<string, string>();
    const split: Together['split'] = new Map();
    // Then, for each message: how many paths, the paths, its kind, its text.
    for (let at = end + 1, count: number; (count = Number(said[at])); at += count + 3) {
      const paths = said.slice(at + 1, at + 1 + count);
      const kind = said[at + 1 + count] ?? '';
      if (kind.startsWith('CONFLICT')) for (const path of paths) conflicts.add(path);
      if (kind.includes('directory rename') && count === 2) moved.set(paths[1] as string, paths[0] as string);
      const [to, other, third] = paths as [string, string, string];
      if (kind === 'CONFLICT (rename/rename)') split.set(to, [other, third]);
      // Its text names first the side that has the new name.
      const text = said[at + 2 + count] ?? '';
      if (kind === 'CONFLICT (rename/delete)') split.set(other, text.indexOf(hash('ours')) < text.indexOf(hash('theirs')) ? [to, null] : [null, to]);
    }
    // In a folder that the other side renamed: said as that side has it, not as git would.
    const before = new Map([...moved].map(([from, at]) => [at, from]));
    for (const names of split.values()) names.forEach((name, i) => name && (names[i] = before.get(name) ?? name));
    const paths = [...new Set([...ours.files.keys(), ...theirs.files.keys(), ...moved.values()])];
    const texts = await filesAt(root, [tree, ...(treeMarked ? [treeMarked] : [])].flatMap((from) => paths.map((path) => `${from}:${path}`)), env);
    if (!texts) return undefined;
    for (const [i, path] of marked.entries()) {
      const to = paths[texts.slice(paths.length).findIndex((text) => text?.includes(`${mark} ${i + 1};`))];
      if (to && to !== path) moved.set(path, to);
    }
    return { files: new Map(paths.map((path, i) => [path, texts[i] ?? null])), moved, conflicts, split, ours: ours.files, theirs: theirs.files };
  } finally {
    dropFolder(dir);
  }
}
