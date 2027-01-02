/**
 * `coop restack`: once shared work is on main, main is merged into a branch that was built on a teammate's, or that
 * a teammate built on, with the version that was shared as the base of each file.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ImportInfo } from '@coop/graph/model';
import { COMPONENT, movesFreely, packageFolder } from '@coop/graph/resolve';
import { LIMITS, type Presence } from '@coop/protocol';
import type { LocalGraph } from './codegraph.ts';
import {
  branchNow,
  changedFiles,
  commitWithFiles,
  commonBase,
  fetchMain,
  fileAt,
  fileSteps,
  gitResult,
  gitVersion,
  headCommit,
  inTheWay,
  isClean,
  isDetached,
  mainRef,
  mergeAttribute,
  merging,
  movedBetween,
  readTogether,
  resolveCommit,
  signsCommits,
  tooOldGit,
  untrackedFiles,
} from './git.ts';
import { joinTouching, mergeBranches, mergeFile } from './merge.ts';
import { mainName, nameList, restackLanded, safeName, shellName } from './policy.ts';
import { stateDir, type Repo } from './repo.ts';
import {
  GONE,
  GONE_HASH,
  LANDED,
  type Adopted,
  type Stack,
  asFile,
  cameBack,
  droppedByBase,
  holds,
  isUndone,
  lacks,
  landedAlone,
  landedScore,
  landedShare,
  lostInMerge,
  madeOf,
  movedAway,
  putTwice,
  undonePart,
} from './stack.ts';

/** How many files of each side `coop restack` reads to see whether the merged result fits together. */
const MAX_MERGED_READ = 300;
/** Not told to give it up: `git rebase --abort` throws away all that another session in the folder has not committed, `git merge --abort` what it has staged (#464). */
const NOT_YOURS = 'If another session in this folder is doing it, leave it to that one, and run this once it is done';
export const duringRebase = (branch: string): string => `a rebase of ${branch} is under way. Finish it first (git rebase --continue), then run this command again. ${NOT_YOURS}`;
export const duringMerge = (branch: string): string => `a merge into ${branch} is under way. Finish it first (git commit), then run this command again. ${NOT_YOURS}`;
export const duringConflict = (branch: string): string => `files of ${branch} are in conflict, as a cherry-pick, a revert or a stash leaves them. Resolve them first, or give that up (git status says how), then run this command again. ${NOT_YOURS}`;
const commitFirst = (paths: string[]): string => `commit your work first: ${nameList(paths.map(safeName))} ${paths.length === 1 ? 'is' : 'are'} not committed (git add, git commit). Then run this command again`;
export const needsGit = (version: [number, number] | null): string => `coop restack, the last step for a branch built on a teammate's work, needs git 2.40 or newer, and co-op found ${version ? `git ${version.join('.')}` : 'none'}: install a newer one, then start a new session`;
/** But of main, once the shared work is on it, `coop restack` makes that merge without the conflicts git stopped at: solved by hand, they were solved for nothing. */
const restackInstead = (doing: 'merge' | 'rebase'): string =>
  `. If you began it yourself because a teammate's work you share is now on ${mainName}, and nobody else has uncommitted changes in this folder, give it up instead (git ${doing} --abort) and run this again: coop restack brings ${mainName} in without the conflicts over that work`;

export interface RestackResult {
  ok: boolean;
  error?: string;
  /** `done`: merged. `nothing`: no branch built on another here. `waiting`: none of it is on the target yet. `conflicts`: it does not merge even so. */
  status: 'done' | 'nothing' | 'waiting' | 'conflicts' | 'refused';
  /** The ref that was merged in, and the merge commit when one was made. */
  onto: string;
  commit?: string;
  /** `absent`: a new file taken from a teammate, and still here, that the target does not have. `back`: one that is gone here as it was in what was taken, and there again: this branch deletes it on the target (#589).
   * `gone`: the target lacks it, and that teammate's branch, still the one it was taken from, no longer changes it. */
  files: { path: string; user: string; role: 'taken' | 'given'; share: number; landed: boolean; absent?: true; back?: true; gone?: true }[];
  /** `deleted`: a conflict about the whole file, which this branch (`here`) or the target (`there`) deleted. `count` 0: git finds none, and has lines twice. */
  conflicts: { path: string; count: number; deleted?: 'here' | 'there' }[];
  /**
   * Files taken from a teammate after they changed them, and deleted or moved on this branch: the merge keeps
   * the deletion, so their changes are in the result only if they were carried over by hand. `fork`: where both branches left main;
   * with conflicts, the base they were found against.
   */
  carried: string[];
  /** The other way round: files a teammate took from this branch before theirs, merged first, deleted or moved them. */
  moved: string[];
  /**
   * Files whose shared version this branch had undone, in whole or in part, by the look of them. `kept`: the merge has
   * main's lines there; else lines of theirs that are on main are not in it, and whether that was meant cannot be told.
   * `yours`: lines of this branch that are not on main, where a teammate merged a file built on them, or an earlier pull request of this branch was changed before its merge; `kept` where the merge has them all the same.
   */
  undone: { path: string; user: string; kept: boolean; yours?: boolean }[];
  /** Files git finds a conflict in where the two changes only touch (#235): both are in the merge. `places`: first and last line of each. */
  joined: { path: string; places: [number, number][] }[];
  /** Files of which the target does not have all that was taken from `user`: the merge, or what conflicts, is without the rest (#263). */
  missing: { path: string; user: string }[];
  fork?: string;
  /**
   * What git cannot see in the merge it made (#87): a file one side brought uses names the other side's `source`
   * removed or, with `of`, that function without the props or parameters it now requires. Nothing in `missing`: `source` itself is gone (#93). `why`: `missing` is in `path` and
   * in `source` (which may be the same file), or is what `path` uses and imports no more (#202), or is the file that both are, each under the name one side gave it (#579). `own`: the file is this branch's.
   */
  misfits: { path: string; own: boolean; source: string; missing: string[]; of?: string; why?: 'twice' | 'unimported' | 'moved' }[];
}

/** What a restack needs of the daemon it runs in. */
export interface Checkout {
  repo: Repo;
  stack: Stack;
  /** These four are replaced while the daemon runs, also during a restack: read where they are used, never kept. */
  readonly own: { branch: string; rebasing: string | null };
  readonly ownBase: string | null;
  readonly code: LocalGraph | null;
  readonly graphLoad: Promise<void> | null;
  readonly peers: ReadonlyMap<string, Presence>;
  log(line: string): void;
  rescan(): Promise<void>;
  /** The next scan tells the teammates, also when it finds the same as the last one. */
  publishAnew(): void;
  readOwn(path: string): { text: string | null } | { error: string };
  misfit(graph: LocalGraph, file: { path: string; text: string }, source: string, was: string, now: string, uses: ImportInfo[]): Promise<{ missing: string[]; gained: Map<string, string[]> }>;
  stillOn(fork: string, head: string): Promise<boolean>;
  earlierOn(item: Adopted, now: string | null): Promise<(string | null)[]>;
}

/** Versions of a file made on a main that has `before`, as they are on one that has `now`; null when one does not merge. */
export async function onMain(versions: string[], before: string | null, now: string | null): Promise<string[] | null> {
  const moved: string[] = [];
  for (const version of versions) {
    if (version === GONE || now === before) moved.push(version);
    else {
      const merged = now === null || before === null ? null : await mergeFile(now, before, version);
      if (!merged || merged.conflicts) return null;
      moved.push(merged.merged);
    }
  }
  return moved;
}

/** What this branch itself added to files other than `path`, from `base` on: where code taken out of `path` may have gone. */
async function addedElsewhere({ repo, readOwn }: Checkout, path: string, base: string, untracked: Iterable<string>): Promise<{ before: string | null; now: string }[]> {
  const found: { before: string | null; now: string }[] = [];
  for (const other of [...new Set([...((await changedFiles(repo.root, base))?.files ?? []), ...untracked])].slice(0, MAX_MERGED_READ)) {
    const disk = other === path ? null : readOwn(other);
    if (disk && 'text' in disk && disk.text !== null) found.push({ before: await fileAt(repo.root, base, other), now: disk.text });
  }
  return found;
}

/**
 * Whether the two sides of a merge just made fit together (#87). The files each side brought are read as merged,
 * and what they import from a file the other side changed is compared between their own side's version of it and the merged one;
 * a file the other side deleted, that they still import, is named as it is (#93).
 */
async function checkMerged({ repo, code: graph, readOwn, misfit }: Checkout, tree: string, head: string, theirs: string): Promise<RestackResult['misfits']> {
  const misfits: RestackResult['misfits'] = [];
  if (!graph) return misfits;
  const changedFrom = async (side: string): Promise<Set<string>> => {
    const { stdout } = await gitResult(repo.root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', side, tree]);
    return new Set(stdout.split('\0').filter((path) => graph.isSupported(path)));
  };
  const brought = await changedFrom(head);
  const mine = await changedFrom(theirs);
  for (const own of [false, true]) {
    const [users, sources, side] = own ? [mine, brought, head] : [brought, mine, theirs];
    const before = new Map<string, string | null>();
    const gone = new Set([...sources].filter((path) => !existsSync(join(repo.root, path))));
    // shortcut: only the first MAX_MERGED_READ files of each side are read; raise it if a larger merge is missed.
    for (const path of [...users].slice(0, MAX_MERGED_READ)) {
      const file = readOwn(path);
      if ('error' in file || file.text === null) continue;
      for (const source of graph.lost(path, file.text, gone)) misfits.push({ path, own, source, missing: [] });
      for (const [source, imports] of graph.imports(path, file.text, sources, true)) {
        if (!sources.has(source)) continue;
        const now = readOwn(source);
        if ('error' in now || (now.text === null && !movesFreely(source))) continue;
        if (!before.has(source)) before.set(source, await fileAt(repo.root, side, source));
        const was = before.get(source);
        if (was == null) continue;
        const { missing, gained } = await misfit(graph, { path, text: file.text }, source, was, now.text ?? '', imports);
        if (missing.length) misfits.push({ path, own, source, missing });
        for (const [of, parts] of gained) misfits.push({ path, own, source, missing: parts, of });
      }
    }
  }
  // What both sides changed, or added next to each other, each right by itself (#202).
  const goFiles = [...brought].filter((path) => path.endsWith('.go')).slice(0, MAX_MERGED_READ);
  for (const path of [...mine].slice(0, MAX_MERGED_READ)) {
    const file = readOwn(path);
    if ('error' in file || file.text === null) continue;
    const text = file.text;
    if (brought.has(path)) {
      const sides = (await Promise.all([fileAt(repo.root, head, path), fileAt(repo.root, theirs, path)])).map((side) => side ?? '');
      const [twice, unimported] = [graph.doubled(path, text, sides), graph.unimported(path, text, sides)];
      if (twice.length) misfits.push({ path, own: true, source: path, missing: twice, why: 'twice' });
      if (unimported.length) misfits.push({ path, own: true, source: path, missing: unimported, why: 'unimported' });
      const [ours, main] = sides as [string, string];
      for (const own of [true, false]) {
        const missing = own ? graph.undeclared(path, text, ours, main) : graph.undeclared(path, text, main, ours);
        if (missing.length) misfits.push({ path, own, source: path, missing });
      }
    }
    if (!path.endsWith('.go')) continue;
    const had = new Set(graph.declares(path, (await fileAt(repo.root, theirs, path)) ?? ''));
    const names = graph.declares(path, text).filter((name) => !had.has(name));
    for (const source of names.length ? goFiles : []) {
      const other = source === path || packageFolder(source) !== packageFolder(path) ? null : readOwn(source);
      if (!other || 'error' in other || other.text === null) continue;
      const twice = graph.sameInPackage(path, text, names, source, other.text, await fileAt(repo.root, head, source));
      if (twice.length) misfits.push({ path, own: true, source, missing: twice, why: 'twice' });
    }
  }
  return misfits;
}

/**
 * Merge main into this branch, taking as the base of each file one branch
 * built on the other the version that was taken, wherever that version is
 * part of main by now. With that base git sees each side's own change and
 * nothing else, which is what makes it merge. Nothing is touched unless the
 * whole merge is clean.
 */
export async function restack(checkout: Checkout, onto: string, force: boolean, whose: string, last: ReadonlySet<string> = new Set()): Promise<RestackResult> {
  const { repo, stack, log, rescan, stillOn, earlierOn } = checkout;
  const blank: RestackResult = { ok: false, status: 'refused', onto, files: [], conflicts: [], carried: [], moved: [], undone: [], joined: [], missing: [], misfits: [] };
  const refuse = (error: string, more: Partial<RestackResult> = {}): RestackResult => ({ ...blank, ...more, ok: false, error });
  await rescan();
  const branch = checkout.own.branch;
  const version = await gitVersion(repo.root);
  if (!version || tooOldGit(version)) return refuse(needsGit(version));
  if (!branch || branch === 'no-commits' || isDetached(branch)) return refuse('check out the branch to restack first');
  const latest = (item: Adopted): Adopted | undefined => stack.recorded(branch).find((entry) => entry.path === item.path && entry.from === item.from);
  const taken = stack.current(branch).map((item) => ({ ...((last.has(item.path) && latest(item)) || item), role: 'taken' as const }));
  const given = stack.builders(branch).map((item) => ({ ...item, baseHash: item.hash, from: item.to, role: 'given' as const }));
  // A file taken from one and given on to another: the version given has the other in it, so it is looked for first.
  const passedOn = (item: { path: string }): boolean => taken.some((entry) => entry.path === item.path);
  const known = [...given.filter(passedOn), ...taken, ...given.filter((item) => !passedOn(item))];
  // A name git could take for an option is not a ref.
  if (onto.startsWith('-')) return refuse(`${onto} is not a ref`);
  const target = onto || (await mainRef(repo.root)) || '';
  const theirs = target ? await resolveCommit(repo.root, target) : null;
  const head = await headCommit(repo.root);
  if (!theirs || !head) return refuse(target ? `${target} is not a commit this checkout knows (${await fetchMain(repo.root)} first?)` : 'no main branch found: say what to merge in with --onto <ref>');
  const name = target.replace(/^refs\/(remotes|heads)\//, '');
  const fork = await commonBase(repo.root, head, theirs);
  if (!fork) return refuse(`this branch and ${name} have no commit in common`, { onto: name });
  if (known.length === 0) {
    // Others can have changed the same lines since what this branch was built on came in (#495). Not HEAD: in a rebase that stopped, that is main's (#523).
    const plain = await gitResult(repo.root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', `refs/heads/${branch}`, theirs], { timeoutMs: 60_000 });
    const [tree, ...names] = plain.stdout.split('\0').filter(Boolean);
    // In a merge or a rebase that is under way, that one is to be finished first, and git says so.
    const loose = tree && !checkout.own.rebasing && !merging(repo.root).length ? await inTheWay(repo.root, head, tree, fork !== head && fork !== theirs) : [];
    if (loose.length) return refuse(commitFirst(loose), { onto: name });
    const finds = tree && plain.code === 1 ? `git finds conflicts${names.length ? ` in ${nameList(names.map(safeName))}` : ''}, to solve in that merge` : 'git could not say whether it conflicts';
    const needs = plain.code === 0 ? 'is all it needs' : `is what it needs, and ${finds}`;
    // What was taken is known to that worktree alone (#460).
    return refuse(`as far as this checkout knows, this branch is not built on a teammate's unmerged work, and no teammate's branch is built on it: a plain git merge ${needs}. If coop adopt ran on it in another worktree, check it out there again and run coop restack there`, { status: 'nothing' });
  }
  if (checkout.own.rebasing) return refuse(duringRebase(branch) + restackInstead('rebase'));
  if (merging(repo.root).length) return refuse(duringMerge(branch) + restackInstead('merge'));
  const users = [...new Set(known.map((item) => item.user))];
  // Said of work that is not there, it would take that work out of this branch.
  if (force && !whose && users.length > 1) return refuse(`say whose work landed in another shape: ${restackLanded(onto)} ${users.map(shellName).join(' | ')}`);
  if (whose && !users.some((user) => user.toLowerCase() === whose.toLowerCase())) return refuse(`this branch shares no unmerged work with ${whose}: ${users.join(', ')}`);
  const result = (more: Partial<RestackResult>): RestackResult => ({ ...blank, onto: name, ...more });
  if (fork === theirs) {
    // Said to have landed, it may have, in another shape.
    const waitsFor = force ? '' : [...new Set(taken.map((item) => item.user))].join(', ');
    const fetch = await fetchMain(repo.root);
    return refuse(waitsFor ? `the work this branch shares with ${waitsFor} is not on ${name} yet, as far as this checkout knows: ${fetch} first if it is merged` : `this branch already contains ${name} as this checkout knows it: ${fetch} first if ${mainName} has moved`, { onto: name, status: 'waiting' });
  }
  const untracked = new Set(await untrackedFiles(repo.root));
  const loose = stack.adopted(branch).filter((item) => untracked.has(item.path)).map((item) => item.path);
  if (loose.length > 0) return refuse(commitFirst(loose), { onto: name });
  if (!(await isClean(repo.root))) return refuse('commit your work first: restack makes a merge commit on top of it', { onto: name });

  // Which of the versions taken or given are part of the target by now.
  const files: RestackResult['files'] = [];
  const bases = new Map<string, string | null>();
  const landed: (typeof known)[number][] = [];
  const carried = new Set<string>();
  const carriedFrom = new Map<string, string[]>();
  // Of what waits: how many of the versions below it are on the target.
  const lower = new Map<string, number>();
  const waits = new Map<string, { user: string; version: string }>();
  /** Whether their board shows the file as changed, or not all that they changed. */
  const mayChange = (owner: Presence, path: string): boolean => isDetached(owner.branch) || owner.lights.length >= LIMITS.maxLights || owner.lights.some((light) => light.kind === 'edit' && light.path === path);
  /** Deletions taken from a teammate, of files that the target has. */
  const deletions: { item: (typeof known)[number]; file: RestackResult['files'][number] }[] = [];
  /** How much of a version is on the target. Of one that git put back here, also how much of the newer one it replaced again: that one landing brings it. */
  const shareOf = (item: (typeof known)[number], atFork: string | null, versions: string[], atTarget: string | null): number => {
    const last = item.role === 'taken' && stack.recorded(branch).find((entry) => entry.path === item.path && entry.hash !== item.hash && entry.before.some((old) => old.hash === item.hash && old.baseHash === item.baseHash));
    const later = last ? stack.versions(last.under, last.baseHash) : null;
    return Math.max(landedShare(atFork, versions, atTarget), later ? landedShare(atFork, later, atTarget) : 0);
  };
  /** Whether what that teammate built on this branch is on the target, by the files they did not delete. */
  const cameFirst = async (user: string): Promise<boolean> => {
    for (const item of given) {
      const text = item.from === user ? stack.versions(item.under, item.baseHash) : null;
      if (text && text.at(-1) !== GONE && landedShare(await fileAt(repo.root, fork, item.path), text, await fileAt(repo.root, theirs, item.path)) >= LANDED) return true;
    }
    return false;
  };
  /** Of each file merged from a shared version: that version, and the one before it. */
  const mergedFrom = new Map<string, { user: string; given: boolean; version: string; previous: string | null; atFork: string | null }>();
  /** Of each file, the version recorded last where another one is the base by judgement: what git did cannot be known. */
  const others = new Map<string, { user: string; given: boolean; text: string }>();
  /** Something of this branch or of a teammate's is on the target in an earlier version than the one shared. */
  let partly = false;
  const movedOn = new Set<string>();
  const undone: RestackResult['undone'] = [];
  const missing: RestackResult['missing'] = [];
  /** The shared files that the target has under another name, and that name. */
  const movedTo = new Map<string, string>();
  /** Those that this branch has under that name too: main brought it in a merge before this one. */
  const movedBefore = new Set<string>();
  const nameHere = (path: string): string => (movedBefore.has(path) ? (movedTo.get(path) as string) : path);
  const names = new Map<string, Promise<Map<string, string>>>();
  const noteUndone = (path: string, user: string, kept: boolean, yours = false): void => {
    if (!undone.some((file) => file.path === path && file.kept === kept && Boolean(file.yours) === yours)) undone.push({ path, user, kept, ...(yours ? { yours } : {}) });
  };
  /** Files of this branch merged with the places where a teammate's version was undone as in that version. */
  const mended = new Map<string, string>();
  /** A version given on with a teammate's newer version in it, which this branch then went back from: without what was newer. */
  const wentBackIn = async (path: string, versions: string[]): Promise<string[]> => {
    const now = taken.find((entry) => entry.path === path);
    const then = now && latest(now);
    const [older, newer, given] = [now && stack.snapshot(now.baseHash), then && stack.snapshot(then.baseHash), versions.at(-1) as string];
    if (older == null || newer == null || older === newer || [older, newer, given].includes(GONE) || !holds(older, newer, given)) return versions;
    const without = await mergeFile(given, newer, older);
    return without.conflicts ? versions : [...versions.slice(0, -1).map((version) => (version === newer ? older : version)), without.merged];
  };
  /** Notes the version recorded last of what `item` is one of in `others`, unless a commit shows that git went back from it. */
  const noteOther = async (item: (typeof known)[number], atFork: string | null, atTarget: string | null): Promise<void> => {
    let [text, given] = [stack.isProven(branch, item.path) ? null : stack.snapshot(((item.role === 'taken' && latest(item)) || item).baseHash), false];
    if (item.role === 'given') {
      const sent = stack.served(branch).filter((one) => one.to === item.from && one.path === item.path);
      const now = sent.find((one) => one.hash === item.hash);
      // Sent is not taken, and may have been taken on another branch than the one that is on main; and main may have this version from here. Nothing is said of a teammate that is not shown.
      const newest = sent.filter((one) => one.confirmedAt > 0 && one.branch === now?.branch && one.at >= item.at).reduce((a, b) => (b.at > a.at ? b : a), item);
      const own = stack.snapshot(item.hash);
      given = newest.hash !== item.hash && own !== null && !madeOf(atFork, [own], atTarget);
      if (given) text = stack.snapshot(newest.hash);
      else if (text !== null) text = own;
      const from = given ? newest.fork : item.fork;
      if (text && from && from !== fork) text = (await onMain([text], await fileAt(repo.root, from, item.path), atFork))?.[0] ?? null;
    }
    if (text !== null && text !== GONE) others.set(item.path, { user: item.user, given, text });
  };
  const elsewhere = (path: string) => () => addedElsewhere(checkout, path, checkout.ownBase ?? fork, untracked);
  for await (const item of readTogether(repo.root, [fork, theirs, head], known)) {
    const said = force && (!whose || item.user.toLowerCase() === whose.toLowerCase());
    let [atFork, atTarget, atHead] = [await fileAt(repo.root, fork, item.path), await fileAt(repo.root, theirs, item.path), await fileAt(repo.root, head, item.path)];
    const kept = stack.versions(item.under, item.baseHash);
    // Main may have come in here since it was given: what it brought is not part of that version.
    let movedHere = kept && item.role === 'given' && item.fork && item.fork !== fork ? await onMain(kept, await fileAt(repo.root, item.fork, item.path), atFork) : null;
    // Main moved it, and that came in here before theirs landed.
    const before = atFork === null && atTarget === null && atHead === null && item.fork && item.fork !== fork ? await fileAt(repo.root, item.fork, item.path) : null;
    if (item.hash !== GONE_HASH && atTarget === null && (atFork ?? before) !== null) {
      // Else paired as in the merge to come, from a commit with the version shared in it: from the fork, a file that was mostly rewritten is another one.
      const pair: [string, string] = before !== null ? [item.fork, fork] : [item.role === 'given' ? head : (checkout.ownBase ?? fork), theirs];
      if (!names.has(pair.join())) names.set(pair.join(), movedBetween(repo.root, ...pair));
      const newName = (await names.get(pair.join()))?.get(item.path);
      const now = newName && before !== null ? await fileAt(repo.root, fork, newName) : null;
      if (now !== null) movedHere = kept && (await onMain(kept, before, now));
      if (newName && (before === null || movedHere)) {
        movedTo.set(item.path, newName);
        atTarget = await fileAt(repo.root, theirs, newName);
        if (now !== null) {
          movedBefore.add(item.path);
          [atFork, atHead] = [now, await fileAt(repo.root, head, newName)];
        }
      }
    }
    const onHere = movedHere ?? kept;
    const versions = onHere && item.role === 'given' ? await wentBackIn(item.path, onHere) : onHere;
    let text = versions?.at(-1);
    if (!versions || text === undefined) continue;
    /** The version of the file before this one: what was made of it since is what says that this very one was built on. */
    let previous: string | null | undefined;
    // With a version that this branch undid as the base, git would take its lines out of main (#187): the base is
    // what is left below it, or main as it was. A new file that is gone counts as undone, unless its code is elsewhere or a teammate built on the deletion.
    const deleted = atFork === null && atHead === null && (given.some((entry) => entry.path === item.path && entry.hash === GONE_HASH) || movedAway(text, null, await elsewhere(item.path)()));
    if (asFile(text) !== atFork && !deleted) {
      const start = item.role === 'taken' && item.fork && item.fork !== fork ? await fileAt(repo.root, item.fork, item.path) : atFork;
      const share = shareOf(item, atFork, versions, atTarget);
      // Taken or given on a main that this branch left again, and not put on this one: as the base it would take that main's lines out.
      const stale = !movedHere && item.fork !== fork && !(await stillOn(item.fork, head));
      const back = item.role === 'taken' && atHead !== null && !last.has(item.path) && !stack.adopted(branch).some((entry) => entry.path === item.path);
      while (versions.length && (stale || back || atHead === atFork || isUndone(versions.length > 1 ? asFile(versions.at(-2) as string) : start, versions.at(-1) as string, atHead, false, item.role === 'taken' && item.was !== ''))) versions.pop();
      if (!versions.length) {
        const there = said || share >= LANDED;
        files.push({ path: item.path, user: item.user, role: item.role, share: Math.round(share * 100) / 100, landed: there });
        if (there) landed.push(item);
        if (there && !stale) await noteOther(item, atFork, atTarget);
        if (there && !stale && atTarget !== atFork) noteUndone(item.path, item.user, true);
        continue;
      }
      text = versions.at(-1) as string;
    }
    // Not a conflict any more (#75), so it is said: whether their change was moved along cannot be told from here. Where the target moved it too, git merges the two or finds a conflict.
    const gone = item.role === 'taken' && text !== GONE && text !== atFork && atHead === null && !movedTo.has(item.path);
    if (gone) carried.add(item.path);
    if (bases.has(item.path) && !gone) {
      // The version given to a third landed, with this one in it.
      if (item.role === 'taken') landed.push(item);
      continue;
    }
    const put = async (version: string): Promise<void> => {
      if (!gone) {
        bases.set(item.path, asFile(version));
        // Taken out before the merge, or still to come: nothing tells. It leaves this branch either way: merged from the fork, what is there can come twice (#263).
        // An equal line that a third person took out or put in lowers the score too: then his version changes nothing on the target. git merges no deletion and no binary file.
        if (item.role === 'taken' && landedScore(atFork, version, atTarget) < 1 && (await mergeFile(atTarget ?? '', atFork ?? '', version).catch(() => null))?.merged !== atTarget) missing.push({ path: item.path, user: item.user });
        if (version !== GONE) mergedFrom.set(item.path, { user: item.user, given: item.role === 'given', version, previous: version === text ? (previous ?? atFork) : atFork, atFork });
        // What this branch gave and then changed is its own to change.
        if ((item.role === 'given' && !passedOn(item)) || version === GONE || atFork === null || atHead === null || atTarget === null) return;
        const part = await undonePart(atFork, version, atHead, atTarget, elsewhere(item.path));
        if (part.text === null) bases.set(item.path, atFork);
        else if (part.text !== undefined) mended.set(item.path, part.text);
        if (part.text !== undefined) noteUndone(item.path, item.user, true);
        if (part.lost) noteUndone(item.path, item.role === 'given' ? '' : item.user, false);
        return;
      }
      // Of a file deleted here, what each teammate changed counts: with nothing else on the target, the deletion is all there is to merge.
      const all = [...(carriedFrom.get(item.path) ?? []), version];
      carriedFrom.set(item.path, all);
      const other = bases.get(item.path);
      const union = other && version !== GONE ? (await mergeFile(other, atFork ?? '', version, ['--union'])).merged : asFile(version);
      bases.set(item.path, madeOf(atFork, all, atTarget) ? atTarget : union);
    };
    const share = shareOf(item, atFork, versions, atTarget);
    if (item.role === 'taken') {
      const chain = stack.recorded(branch).find((entry) => entry.path === item.path && entry.from === item.from);
      const at = chain?.before.findIndex((old) => old.baseHash === item.baseHash) ?? -1;
      const before = at < 0 ? chain?.before.at(-1) : chain?.before[at - 1];
      previous = before && stack.snapshot(before.baseHash);
    } else if (atTarget !== null && text !== GONE) {
      // What is on the target may be an earlier version of this branch, merged from here or by a teammate who had taken that one.
      // Main may have come in here since: they are looked for as they are on it.
      const onFork = async (version: string | null, main: string | null): Promise<string | null> =>
        version === null || !main || main === fork ? version : ((await onMain([version], await fileAt(repo.root, main, item.path), atFork))?.[0] ?? null);
      const older = await Promise.all(stack.served(branch).filter((one) => one.to === item.from && one.path === item.path && one.at < item.at).sort((a, b) => b.at - a.at).map((one) => onFork(stack.snapshot(one.hash), one.fork)));
      const own = (await Promise.all((await fileSteps(repo.root, fork, head, item.path)).map(async (step) => onFork(step.after, await commonBase(repo.root, step.commit, theirs))))).reverse();
      const on = (version: string): number => landedScore(atFork, version, atTarget);
      const landedOf = (versions: (string | null)[]): string[] => versions.filter((version): version is string => version !== null && version !== GONE && version !== atFork && (version === text || on(version) >= LANDED));
      const steps = [...(await fileSteps(repo.root, fork, theirs, item.path)), { before: atFork, after: atTarget }];
      // With a later version as the base, what came after it would leave this branch (#274).
      const base = said ? null : await landedAlone(atFork, landedOf([...(own.includes(text) ? [] : [text]), ...own, ...older]), text, steps);
      // Of a file that is a teammate's too, their version has to be in it.
      if (base !== null && taken.every((entry) => entry.path !== item.path || landedScore(atFork, stack.snapshot(entry.baseHash) ?? GONE, base) >= LANDED)) {
        await put(base);
        // The version given is older than that one, or all of it is there: nobody waits for it any more.
        const landedToo = share === 1 || (own.includes(base) && own.indexOf(text) > own.indexOf(base));
        files.push({ path: item.path, user: item.user, role: item.role, share: Math.round(share * 100) / 100, landed: landedToo });
        if (landedToo) landed.push(item);
        else partly = true;
        continue;
      }
      // What was written after the version given is not the one before it.
      previous = landedOf([...older, ...own.slice(own.indexOf(text) + 1)]).filter((version) => version !== text).sort((a, b) => on(b) - on(a))[0] ?? older[0];
    }
    // A new file that the target does not have is not there, whatever is said: as the base it would leave this branch too.
    const there = (said && (atFork !== null || atTarget !== null || text === GONE)) || share >= LANDED || (item.role === 'given' && atFork !== null && atTarget === null && text !== GONE && (await cameFirst(item.from)));
    if (there && item.role === 'given' && atTarget === null && text !== GONE) movedOn.add(item.path);
    const absent = item.role === 'taken' && !there && atFork === null && atTarget === null && atHead !== null;
    files.push({ path: item.path, user: item.user, role: item.role, share: Math.round(share * 100) / 100, landed: there, ...(absent ? { absent } : {}) });
    if (there) {
      await put(text);
      await noteOther(item, atFork, atTarget);
      landed.push(item);
    } else if (item.role === 'taken') {
      let count = versions.length - 1;
      while (count > 0 && landedShare(atFork, versions.slice(0, count), atTarget) < LANDED) count--;
      lower.set(`${item.path}|${item.from}`, count);
      waits.set(item.path, { user: item.user, version: text });
      if (count > 0) await put(versions[count - 1] as string);
      const file = files.at(-1);
      if (file && text === GONE && atTarget !== null && atHead === null) deletions.push({ item, file });
      const owner = checkout.peers.get(item.from);
      if (file && text !== GONE && item.branch !== '' && owner?.branch === item.branch && !mayChange(owner, item.path)) file.gone = true;
    }
  }
  // Not to come any more: their branch has the file again, or the rest of it landed.
  const back = deletions.filter(({ item }) => {
    const owner = checkout.peers.get(item.from);
    if (owner && mayChange(owner, item.path)) return false;
    return landed.some((one) => one.from === item.from) || (item.branch !== '' && owner?.branch === item.branch);
  });
  for (const { file } of back) file.back = true;
  /** Of every file that did not merge, by what `git merge-tree` printed after the tree and before a blank line: `<mode> <hash> <side>` for each side that has it. */
  const sidesIn = (stdout: string): Map<string, string[]> => {
    const lines = stdout.split('\n').slice(1);
    const sides = new Map<string, string[]>();
    for (const line of lines.slice(0, lines.indexOf(''))) {
      const [side = '', path = ''] = line.split('\t');
      sides.set(path, [...(sides.get(path) ?? []), side]);
    }
    return sides;
  };
  const conflictsIn = async (stdout: string, tree: string): Promise<RestackResult['conflicts']> => {
    const conflicts: RestackResult['conflicts'] = [];
    for (const [path, sides] of sidesIn(stdout)) {
      const text = (await gitResult(repo.root, ['show', `${tree}:${path}`])).stdout;
      // 1 is the base, 2 this branch, 3 the target. A renamed file has all three under its new name, and one that both renamed has one under each of its names.
      const has = sides.map((side) => side.at(-1)).join('');
      const deleted = has === '13' ? 'here' : has === '12' ? 'there' : undefined;
      conflicts.push({ path, count: Math.max(1, (text.match(/^<<<<<<< /gm) ?? []).length), ...(deleted ? { deleted } : {}) });
    }
    return conflicts;
  };
  /** The tree of a merge with conflicts, without them, when in every file the two changes only touch: see `joinTouching`. */
  const join3 = async (stdout: string, tree: string, base: string, ours: string, theirs: string): Promise<{ tree: string; joined: RestackResult['joined'] } | null> => {
    await checkout.graphLoad;
    const texts = new Map<string, string>();
    const joined: RestackResult['joined'] = [];
    for (const [path, sides] of sidesIn(stdout)) {
      const modes = sides.map((side) => side.split(' ')[0]);
      // Only code, which a build and tests read: in a lock file, JSON or YAML an entry is several lines, and one put together wrong shows nowhere. Nor in the style of a component.
      if (modes.length !== 3 || new Set(modes).size > 1 || !checkout.code?.isSupported(path) || COMPONENT.test(path) || !/^(unspecified|text|set)?$/.test(await mergeAttribute(repo.root, path))) return null;
      const [mine, under, main] = [await fileAt(repo.root, ours, path), await fileAt(repo.root, base, path), await fileAt(repo.root, theirs, path)];
      const file = mine === null || under === null || main === null ? null : await joinTouching(mine, under, main).catch(() => null);
      if (!file) return null;
      texts.set(path, file.text);
      joined.push({ path, places: file.places });
    }
    const conflicted = await gitResult(repo.root, ['commit-tree', tree, '-p', ours, '-m', 'coop: a merge to join']);
    const commit = conflicted.code === 0 && texts.size ? await commitWithFiles(repo.root, conflicted.stdout.trim(), texts, 'coop: joined', join(stateDir(repo), 'restack.index')) : null;
    const whole = commit && (await gitResult(repo.root, ['rev-parse', `${commit}^{tree}`])).stdout.trim();
    return whole ? { tree: whole, joined } : null;
  };
  /** The files where git, which makes `tree` of `ours` and the target, puts in once more what is on the target already, and calls it no conflict (#263). */
  const twiceIn = async (ours: string, tree: string, among: Iterable<[string, { user: string }]>, conflicts: RestackResult['conflicts'] = []): Promise<RestackResult['missing']> => {
    const twice: RestackResult['missing'] = [];
    const silent = [...among].flatMap(([path, { user }]) => (conflicts.some((conflict) => conflict.path === path) ? [] : [{ path, user }]));
    for await (const file of readTogether(repo.root, [ours, theirs, tree, fork], silent)) {
      const [mine, main, now, atFork] = await Promise.all([ours, theirs, tree, fork].map((commit) => fileAt(repo.root, commit, nameHere(file.path))));
      if (mine == null || main == null || now == null) continue;
      if (putTwice(atFork ?? null, main, now, (await gitResult(repo.root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', '--histogram', '-U0', ours, tree, '--', nameHere(file.path)])).stdout)) twice.push(file);
    }
    return twice;
  };
  /** Stops where it does that in a file that waits. */
  const stopTwice = async (ours: string, tree: string, base: string, conflicts: RestackResult['conflicts'] = []): Promise<RestackResult | null> => {
    const twice = await twiceIn(ours, tree, waits, conflicts);
    const names = twice.map(({ path }) => path);
    return twice.length ? result({ status: 'conflicts', files, conflicts: names.map((path) => ({ path, count: 0 })), missing: twice, fork: base, error: `git would put lines that this branch and ${name} both have there twice, without a conflict: ${names.join(', ')}` }) : null;
  };
  if (landed.length === 0 && !partly && back.length < known.length) {
    const others = [...new Set(known.map((item) => item.user))].join(', ');
    const plain = await gitResult(repo.root, ['merge-tree', '--write-tree', head, theirs], { timeoutMs: 60_000 });
    const tree = plain.stdout.split('\n')[0]?.trim() ?? '';
    const conflicts = plain.code === 1 ? await conflictsIn(plain.stdout, tree) : [];
    // Who waits may merge the target all the same, and only here is it known what git does then (#907).
    if (taken.length) return (tree && (await stopTwice(head, tree, fork, conflicts))) || result({ status: 'waiting', files, error: `none of the work this branch shares with ${others} is on ${name} yet` });
    // Others build on this branch and it on nobody: it goes in by a plain merge, which can conflict as any other, or have lines twice (#912).
    const twice = tree ? await twiceIn(head, tree, new Map(given.map((item) => [item.path, item])), conflicts) : [];
    return result({ status: 'waiting', files, conflicts: [...conflicts, ...twice.map(({ path }) => ({ path, count: 0 }))], error: `this branch waits for nobody: ${others} built on it, and none of that is on ${name} yet` });
  }
  const named = (texts: Map<string, string | null>): Map<string, string | null> => new Map([...texts].map(([path, text]) => [nameHere(path), text]));
  const base = await commitWithFiles(repo.root, fork, named(bases), `coop: merge base of ${branch} and ${name}`, join(stateDir(repo), 'restack.index'));
  const ours = mended.size ? await commitWithFiles(repo.root, head, named(mended), `coop: ${branch}, with what it had undone`, join(stateDir(repo), 'restack.index')) : head;
  if (!base || !ours) return refuse('could not write the merge base (see the daemon log)', { onto: name, files });
  const merged = await gitResult(repo.root, ['merge-tree', '--write-tree', `--merge-base=${base}`, ours, theirs], { timeoutMs: 60_000 });
  let tree = merged.stdout.split('\n')[0]?.trim() ?? '';
  let joined: RestackResult['joined'] = [];
  if (merged.code === 1 && /^[0-9a-f]{40,64}$/.test(tree)) {
    const conflicts = await conflictsIn(merged.stdout, tree);
    const conflicted = conflicts.map((conflict) => conflict.path);
    // Went back only by the look of it, and it does not merge so: then as built on the version taken last.
    const guesses = last.size ? [] : conflicted.filter((path) => stack.isGuess(branch, path) || (!stack.isProven(branch, path) && taken.some((item) => item.path === path && latest(item)?.baseHash !== item.baseHash)));
    const again = guesses.length ? await restack(checkout, onto, force, whose, new Set(guesses)) : null;
    if (again?.ok) return again;
    const whole = last.size ? null : await join3(merged.stdout, tree, base, ours, theirs);
    if (!whole) return result({ status: 'conflicts', files, conflicts, missing: missing.filter((file) => conflicted.includes(movedTo.get(file.path) ?? file.path)), fork: base, error: `${name} does not merge into ${branch} even on top of the shared versions` });
    ({ tree, joined } = whole);
  } else if (merged.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return refuse(`git merge-tree failed: ${(merged.stderr || merged.stdout).trim().split('\n')[0] ?? 'no output'}`, { onto: name, files });

  const stop = await stopTwice(ours, tree, base);
  if (stop) return stop;
  // No side's lines go without a word: see `lostInMerge`.
  const merges = new Set([...bases.keys(), ...others.keys(), ...waits.keys(), ...joined.map((file) => file.path)]);
  for await (const { path } of readTogether(repo.root, [ours, theirs, tree, fork], [...merges].map((path) => ({ path })))) {
    const at = movedTo.get(path) ?? path;
    const [mine, main, now, atFork] = [(await fileAt(repo.root, ours, path)) ?? (await fileAt(repo.root, ours, at)), await fileAt(repo.root, theirs, at), await fileAt(repo.root, tree, at), await fileAt(repo.root, fork, nameHere(path))];
    const from = mergedFrom.get(path);
    // A deletion taken from a teammate whose other work is on the target, and the deletion is not.
    if (from && now === null && mine === null && main !== null && !carried.has(path) && files.some((file) => file.landed && file.user === from.user)) noteUndone(path, from.user, false);
    if (now === null || mine === null || main === null) continue;
    const lost = async (side: string, other: string, steps?: () => Promise<(string | null)[]>): Promise<boolean> =>
      from !== undefined &&
      (await lostInMerge(atFork, from.previous, from.version, side, other, now, async () => (await gitResult(repo.root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', '-U0', '-M', base, tree, '--', path, at])).stdout, steps)).length > 0;
    // Taken out here and moved on main: git puts it back, though before the merge it may have seemed to be missing (#263).
    const [his, used] = [waits.get(path) ?? from, bases.has(path) ? (bases.get(path) as string | null) : atFork];
    const back = his && cameBack(used, his.version, mine, main, now);
    if (back && !lacks(atFork, main, now)) undone.splice(0, undone.length, ...undone.filter((file) => file.path !== path));
    if (back) noteUndone(path, his.user, true);
    if (from?.given && (await lost(mine, main, async () => (await fileSteps(repo.root, fork, theirs, path)).map((step) => step.after)))) noteUndone(path, from.user, false, true);
    // What this branch had taken out by the version it gave is its own change too.
    else if (from?.given && from.previous !== null && cameBack(used, from.previous, mine, main, now)) noteUndone(path, from.user, true);
    // Main's lines count whatever the record says: it may be wrong about what this branch was built on. Of the version it gave, what its own commits took out is its own change.
    const dropped = (!from?.given && (await lost(main, mine))) || (await droppedByBase(atFork, mine, main, now, async () => (await fileSteps(repo.root, fork, head, nameHere(path))).map((step) => step.after)));
    // A second try is for lines that were rewritten here: where it only takes main's out, the conflict of the first is the better answer.
    if (dropped && last.has(path)) return refuse(`${path} does not merge`);
    if (dropped || (last.has(path) && lacks(atFork, main, now))) noteUndone(path, from && !from.given ? from.user : '', false);
    // What git did to a file is judged from its text and the reflog. Where the version recorded last gives another merge, a line rests on that, so it is said.
    const other = others.get(path);
    if (!other || other.text === used || undone.some((file) => file.path === path)) continue;
    const [asIs, asRecorded] = [await mergeFile(mine, used ?? '', main), await mergeFile((await fileAt(repo.root, head, nameHere(path))) ?? '', other.text, main)];
    if (asIs.merged !== asRecorded.merged) noteUndone(path, other.user, true, other.given);
  }

  const theirNames = [...new Set(files.filter((file) => file.landed || file.back || bases.has(file.path)).map((file) => file.user))].join(', ');
  const message =
    `Merge ${name} into ${branch}\n\n` +
    `coop restack: ${bases.size} file(s) of this branch and of ${theirNames}'s were built one on the other before either was merged. ` +
    `They are merged against the version that was shared, not against the commit both branches left main at.\n`;
  // commit-tree does not read commit.gpgsign. A signer that waits for a passphrase nobody can type ends with gitResult's timeout.
  const sign = await signsCommits(repo.root);
  const commit = await gitResult(repo.root, ['commit-tree', ...(sign ? ['-S'] : []), tree, '-p', head, '-p', theirs, '-m', message]);
  if (commit.code !== 0 && sign) {
    const why = commit.code === -1 ? 'the signing program did not answer in time' : commit.stderr.trim().replace(/\s+/g, ' ').slice(0, 300);
    return refuse(
      `could not sign the merge commit, as commit.gpgsign asks: ${why}. Nothing was changed. co-op signs in the background, without a terminal to ask for a passphrase: ` +
        `unlock the key first (gpg: sign something in a terminal; ssh: ssh-add, with user.signingkey naming the .pub file), then run coop restack again`,
      { onto: name, files },
    );
  }
  if (commit.code !== 0) return refuse(`could not write the merge commit: ${commit.stderr.trim().split('\n')[0] ?? ''}`, { onto: name, files });
  // Signing takes its time: the merge would go to whatever branch is checked out by now.
  if ((await branchNow(repo.root)) !== branch) return refuse(`${branch} is not checked out any more: nothing was changed`, { onto: name, files });
  // No time limit: killed, it leaves the branch moved and unreported, or main's files half written.
  const moved = await gitResult(repo.root, ['merge', '--ff-only', '--quiet', commit.stdout.trim()], { timeoutMs: 0 });
  if (moved.code !== 0) return refuse(`could not move ${branch} to the merge commit: ${moved.stderr.trim().replace(/\s+/g, ' ').slice(0, 300)}`, { onto: name, files });
  // What still waits for another teammate's branch is from here on measured from the main that was just merged.
  const waiting: Parameters<Stack['refork']>[2] = [];
  for (const item of taken) {
    const versions = stack.versions(item.under, item.baseHash);
    const count = lower.get(`${item.path}|${item.from}`);
    // One that main had moved before this stays with the main it was taken on, where it has its old name.
    if (!versions || count === undefined || movedBefore.has(item.path)) continue;
    const before = count > 0 ? asFile(versions[count - 1] as string) : await fileAt(repo.root, fork, item.path);
    const now = await fileAt(repo.root, theirs, item.path);
    const moved = await onMain(versions.slice(count), before, now);
    // Where that does not merge it stays as it was: main's lines then count as this branch's, and nothing is lost.
    const recorded = stack.recorded(branch).find((entry) => entry.path === item.path && (entry.hash === item.hash || entry.before.some((old) => old.hash === item.hash)));
    if (moved) waiting.push({ path: item.path, from: item.from, hash: item.hash, text: moved.pop() as string, under: moved, before: recorded ? await earlierOn(recorded, now) : [] });
  }
  if (waiting.length) stack.refork(branch, theirs, waiting);
  // From here on that deletion is this branch's own.
  stack.settle(branch, theirs, [...landed, ...back.map(({ item }) => item)]);
  log(`stack: ${branch} restacked on ${name} (${commit.stdout.trim().slice(0, 10)}), ${bases.size} shared file(s)`);
  checkout.publishAnew();
  // This command often starts the daemon: the graph may still be loading, and the rescan fills it.
  await checkout.graphLoad;
  await rescan();
  const misfits: RestackResult['misfits'] = await checkMerged(checkout, tree, head, theirs).catch((error) => {
    log(`could not check that the merged files fit together: ${String(error)}`);
    return [];
  });
  // One that both moved is a deletion to git once theirs was taken. Without what was taken, it still says where each has it.
  if (taken.some(({ path }) => bases.get(path) === null)) {
    const files = new Map<string, string | null>();
    const kept = (path: string): string => `${path}~kept`;
    for (const { path } of taken) {
      const mine = bases.get(path) === null ? await fileAt(repo.root, head, path) : null;
      // The old one, kept beside theirs: under another name git says whether it is still that file, or one of this branch's own at its path.
      if (mine !== null) files.set(kept(path), mine);
      if (mine !== null || (await fileAt(repo.root, fork, path)) === null) files.set(path, null);
    }
    const both = await mergeBranches(repo.root, { parents: [head], files }, { parents: [theirs], files: new Map() }).catch(() => undefined);
    for (const [path, [to, there]] of both?.split ?? []) {
      const here = to === kept(path) ? path : to;
      if (bases.get(path) === null && here && there && [here, there].every((name) => existsSync(join(repo.root, name)))) misfits.push({ path: here, own: true, source: there, missing: [path], why: 'moved' });
    }
  }
  return result({ ok: true, status: 'done', commit: commit.stdout.trim(), files, carried: [...carried], moved: [...movedOn], undone: undone.map((file) => ({ ...file, path: movedTo.get(file.path) ?? file.path })), joined, missing, fork, misfits });
}
