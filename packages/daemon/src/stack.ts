/**
 * Building on a teammate's unmerged work.
 *
 * Two changes that need the same lines cannot be placed so that they merge:
 * one has to be made on top of the other. A checkout can therefore take a
 * teammate's unmerged version of a file into its working tree and change that.
 * What makes this merge later is remembering exactly which text was taken, the
 * snapshot: it is the base the two branches really share for that file, where
 * git only knows the commit both left main at.
 *
 * This module keeps that memory, per branch, in the checkout's git directory:
 * what this branch took from whom, and what it gave to whom. It writes nothing
 * to the branch itself.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { rootSymbol } from '@coop/graph/model';
import { goPackage, packageFolder, pythonModule, resolveAmong, type Aliases } from '@coop/graph/resolve';
import { LIMITS, isSnapshotHash, type Light } from '@coop/protocol';
import { diffTexts } from './delta.ts';
import { writeBatch, type FileWrite } from './file-batch.ts';
import { cameFrom, commitWithFiles, fileAt, fileSteps, gitResult, headMoves, resolveCommit, setRef } from './git.ts';
import { mergeFile } from './merge.ts';
import { branchName, personName } from './policy.ts';
import { stateDir, type Repo } from './repo.ts';

/** The name of an exact text: what both sides quote to say "this version". */
export const snapshotHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/**
 * The snapshot of a file that does not exist in the version taken: the teammate
 * deleted it. No text coop shares contains a NUL, so it is no file's content.
 */
export const GONE = '\0coop: deleted in that version\n';
export const GONE_HASH = snapshotHash(GONE);
/** `snapshotHash` of a file of this checkout, whatever its line ends are. */
export const textHash = (text: string): string => snapshotHash(text.replace(/\r\n/g, '\n'));
/** A snapshot as a file: null when it stands for "deleted". */
export const asFile = (snapshot: string): string | null => (snapshot === GONE ? null : snapshot);

/** A file of this branch that is a teammate's unmerged version, with this checkout's changes on top. */
export interface Adopted {
  path: string;
  /** Exactly what the peer sent. Both checkouts identify the snapshot by this hash. */
  hash: string;
  /** The same changes on our fork of main, before any of our own edits. */
  baseHash: string;
  /** The checkout it was taken from. */
  from: string;
  user: string;
  at: number;
  /** The file was not on main when it was taken: it is theirs entirely. */
  added: boolean;
  /** The commit this branch had left main at when the file was taken. Empty when unknown. */
  fork: string;
  /**
   * The versions theirs was made from, on that same fork, the lowest first: the file as a third teammate had it,
   * when the branch it was taken from is itself built on one. Empty when theirs was made from main.
   */
  under: string[];
  /** The branch their checkout was on. Empty when unknown. */
  branch: string;
  /** What this adoption replaced here, the oldest first: git can bring one of them back (`git reset --hard`). */
  before: Adopted[];
  /** The hash of the file as it was before this was taken, with this checkout's changes: git may bring that back. Empty when nothing was written, or unknown. */
  was: string;
  /** Git had taken out what was taken of the file before, and nothing of it was there when this was written. */
  anew: boolean;
  /** HEAD's newest reflog entry when it was taken (see `headMark`); null when unknown. */
  mark: string | null;
  /** The `baseHash` of the version in `before` that a scan has seen git put back; empty when none was seen. */
  seen: string;
  /** The snapshot of the lines that this checkout had written too (`alsoOwn`). Empty when there are none, or unknown. */
  own: string;
  /** The snapshot of the version as it would be without those lines, on `fork`. Empty when there are none, or they do not come apart. */
  without: string;
  /** The snapshot of the file as it last was here before a scan saw it as main has it. Empty when that was not seen, and once that text or the version is here again. */
  left: string;
}

/** A version of a file of this branch that a teammate took to build on. */
export interface Served {
  path: string;
  hash: string;
  /** The checkout that took it. */
  to: string;
  user: string;
  at: number;
  /** When their own board said their branch is built on this very version; 0 until it does. */
  confirmedAt: number;
  /** The branch of theirs that was so. Empty until then, or unknown. */
  branch: string;
  /** The versions below it that this branch had taken from others: see `Adopted.under`. */
  under: string[];
  /** The commit this branch had left main at when the file was given. Empty when unknown. */
  fork: string;
}

/** What a branch had taken and given before main came in, for as long as that merge or rebase can be given up. */
interface Past {
  /** The commit of main that came in. */
  main: string;
  at: number;
  adopted: Adopted[];
  /** The versions given that were forgotten because of it. */
  served: Served[];
}

interface BranchStack {
  adopted: Adopted[];
  served: Served[];
  /** The oldest first. */
  past: Past[];
}

/** How many versions of one file given to one teammate are remembered. */
const MAX_SERVED_VERSIONS = 16;
const MAX_REPLACED = 16;
const MAX_SERVED = 10 * LIMITS.maxAdopted;
/** How many times that main came in can be taken back. */
const MAX_PAST = 8;
const MAX_DROPPED = 1000;
const SERVED_TTL_MS = 60 * 24 * 3_600_000;

/** A branch name as part of a ref name: git refuses some characters there. */
const refPart = (branch: string): string => branch.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-/.]+|[-/.]+$/g, '') || 'branch';

const droppedKey = (branch: string, { path, hash }: Adopted): string => `${branch}|${path}|${hash}`;

export class Stack {
  private branches = new Map<string, BranchStack>();
  /** The branch the checkout was last seen on. */
  private on = '';
  /** What was dropped, as `droppedKey` names it, the oldest first: another branch here may still have it, see `follow`. */
  private dropped: string[] = [];
  /** By branch, the files taken that the working tree has as main does: see `setUndone`. */
  private readonly undone = new Map<string, ReadonlySet<string>>();
  /** By branch, the entries whose file is at a version taken earlier, with that one. */
  private readonly back = new Map<string, ReadonlyMap<Adopted, Adopted>>();
  /** By branch, the files of which nothing but their text says that they went back. */
  private readonly guessed = new Map<string, ReadonlySet<string>>();
  /** By branch, the files that a commit in HEAD's reflog shows git to have put back. */
  private readonly proven = new Map<string, ReadonlySet<string>>();
  /** The base commit last written for each branch, and what it was made of. */
  private bases = new Map<string, { key: string; commit: string }>();
  private readonly cleared = new Set<string>();
  private cleaned = false;
  private readonly repo: Repo;
  private readonly log: (line: string) => void;
  private readonly file: string;
  private readonly snapshots: string;

  constructor(repo: Repo, log: (line: string) => void) {
    this.repo = repo;
    this.log = log;
    this.file = join(stateDir(repo), 'stack.json');
    this.snapshots = join(stateDir(repo), 'snapshots');
    this.load();
  }

  private load(): void {
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as { on?: unknown; dropped?: unknown; branches?: Record<string, { adopted?: unknown; served?: unknown; past?: unknown }> };
      if (typeof saved.on === 'string') this.on = saved.on;
      if (Array.isArray(saved.dropped)) this.dropped = saved.dropped;
      for (const [branch, raw] of Object.entries(saved.branches ?? {})) {
        const entry = (item: unknown): Record<string, unknown> | null => {
          const r = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : null;
          return r && typeof r.path === 'string' && r.path && isSnapshotHash(r.hash) && typeof r.user === 'string' ? r : null;
        };
        const hashes = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isSnapshotHash) : []);
        const read = (value: unknown): Adopted[] =>
          (Array.isArray(value) ? value : []).flatMap((item) => {
            const r = entry(item);
            if (!r || typeof r.from !== 'string') return [];
            const hash = r.hash as string;
            return {
              path: r.path as string,
              hash,
              baseHash: isSnapshotHash(r.baseHash) ? r.baseHash : hash,
              from: r.from,
              user: personName(r.user as string),
              at: Number(r.at) || 0,
              added: r.added === true,
              fork: typeof r.fork === 'string' ? r.fork : '',
              under: hashes(r.under),
              branch: branchName(typeof r.branch === 'string' ? r.branch : ''),
              before: read(r.before),
              was: isSnapshotHash(r.was) ? r.was : '',
              anew: r.anew === true,
              mark: typeof r.mark === 'string' ? r.mark : null,
              seen: isSnapshotHash(r.seen) ? r.seen : '',
              own: isSnapshotHash(r.own) ? r.own : '',
              without: isSnapshotHash(r.without) ? r.without : '',
              left: isSnapshotHash(r.left) ? r.left : '',
            };
          });
        const readServed = (value: unknown): Served[] => (Array.isArray(value) ? value : []).flatMap((item) => {
          const r = entry(item);
          return r && typeof r.to === 'string' ? [{ path: r.path as string, hash: r.hash as string, to: r.to, user: personName(r.user as string), at: Number(r.at) || 0, confirmedAt: Number(r.confirmedAt) || 0, branch: branchName(typeof r.branch === 'string' ? r.branch : ''), under: hashes(r.under), fork: typeof r.fork === 'string' ? r.fork : '' }] : [];
        });
        const adopted = read(raw.adopted);
        const served = readServed(raw.served);
        const past = (Array.isArray(raw.past) ? raw.past : []).flatMap((item: Partial<Record<keyof Past, unknown>> | null) => (typeof item?.main === 'string' ? [{ main: item.main, at: Number(item.at) || 0, adopted: read(item.adopted), served: readServed(item.served) }] : []));
        if (adopted.length || served.length || past.length) this.branches.set(branch, { adopted, served, past });
      }
    } catch {
      // Nothing saved, or not readable: this checkout builds on nobody.
    }
  }

  private save(): void {
    try {
      this.persist(new Map(this.branches), []);
    } catch (error) {
      this.log(`could not save what this branch builds on: ${String(error)}`);
    }
  }

  private persist(branches: Map<string, BranchStack>, changes: FileWrite[]): void {
    const cutoff = Date.now() - SERVED_TTL_MS;
    for (const [branch, entry] of branches) {
      const served = entry.served.filter((item) => item.at >= cutoff).slice(-MAX_SERVED);
      const past = entry.past.filter((item) => item.at >= cutoff);
      if (entry.adopted.length || served.length || past.length) branches.set(branch, { ...entry, served, past });
      else branches.delete(branch);
    }
    changes.push({ file: this.file, text: JSON.stringify({ v: 1, on: this.on, dropped: this.dropped, branches: Object.fromEntries(branches) }), mode: 0o600 });
    writeBatch(this.repo.root, changes, this.log);
    this.branches = branches;
    // The stack is committed. A cleanup failure must never undo the working tree.
    try {
      // A snapshot nothing refers to any more is only someone's old code on this disk.
      const used = new Set<string>();
      for (const entry of this.branches.values()) {
        const adopted = [entry, ...entry.past].flatMap((part) => part.adopted).flatMap((item) => [item, ...item.before]);
        for (const item of adopted) used.add(item.baseHash).add(item.own).add(item.without).add(item.left);
        for (const item of [...adopted, ...[entry, ...entry.past].flatMap((part) => part.served)]) for (const hash of [item.hash, ...item.under]) used.add(hash);
      }
      for (const name of this.listSnapshots()) if (!used.has(name)) unlinkSync(join(this.snapshots, name));
    } catch (error) {
      this.log(`could not remove old snapshots: ${String(error)}`);
    }
  }

  private listSnapshots(): string[] {
    try {
      return readdirSync(this.snapshots).filter(isSnapshotHash);
    } catch {
      return [];
    }
  }

  private branch(name: string): BranchStack {
    let entry = this.branches.get(name);
    if (!entry) this.branches.set(name, (entry = { adopted: [], served: [], past: [] }));
    return entry;
  }

  /**
   * What branches that are gone from this repository leave: the ref, also of a worktree that was removed, and what was taken
   * there, once it is as old as a version given may be. Once per run of the daemon.
   */
  private async clean(): Promise<void> {
    if (this.cleaned) return;
    this.cleaned = true;
    const { code, stdout } = await gitResult(this.repo.root, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/coop/base']);
    if (code !== 0) return;
    const refs = stdout.split(/\r?\n/);
    const here = new Set(refs.flatMap((ref) => (ref.startsWith('refs/heads/') ? [ref.slice('refs/heads/'.length)] : [])));
    const kept = new Set([...here].map((branch) => `refs/coop/base/${refPart(branch)}`));
    for (const ref of refs) if (ref.startsWith('refs/coop/') && !kept.has(ref)) await setRef(this.repo.root, ref, null);
    const old = [...this.branches].filter(([branch, { adopted }]) => !here.has(branch) && adopted.length && adopted.every((item) => item.at < Date.now() - SERVED_TTL_MS));
    for (const [, entry] of old) entry.adopted = [];
    if (old.length) this.save();
  }

  /**
   * The checkout is on `branch` now. One made from the branch it was on, or that one under a new name, holds the
   * same work: what was taken and given goes with it. Asked once per change of branch, so a file dropped stays dropped.
   */
  async arrive(branch: string): Promise<void> {
    await this.clean();
    if (branch === this.on) return;
    const before = this.on;
    this.on = branch;
    const here = this.branches.get(branch);
    if (before && !here?.adopted.length && !here?.served.length) {
      for (const from of await cameFrom(this.repo.root, branch)) {
        const record = this.branches.get(from);
        if (record) {
          this.branches.set(branch, structuredClone(record));
          if (!(await resolveCommit(this.repo.root, `refs/heads/${from}`))) {
            this.branches.delete(from);
            this.bases.delete(from);
            await setRef(this.repo.root, `refs/coop/base/${refPart(from)}`, null);
          }
          this.log(`stack: ${branch} goes on from ${from}, with what that one was built on`);
        }
        if (record || from === before) break;
      }
    }
    if (this.branches.size) this.save();
  }

  /**
   * A commit made on another branch here was moved to this one (`git cherry-pick`, or a branch made on it before the other was reset):
   * the versions taken that it has go with it. `touched`: the files that the commits of this branch, `fork..head`, changed.
   */
  async follow(branch: string, fork: string, head: string, touched: () => Promise<ReadonlyMap<string, unknown>>): Promise<void> {
    // Of one that landed, or was dropped, the commit can still be here.
    const past = this.branches.get(branch)?.past.flatMap((one) => one.adopted.map((item) => droppedKey(branch, item))) ?? [];
    const had = new Set([...past, ...this.dropped]);
    const has = ({ path }: Adopted): boolean => this.recorded(branch).some((one) => one.path === path);
    const others = [...this.branches].flatMap(([from, { adopted }]) => adopted.filter((item) => !has(item) && !had.has(droppedKey(branch, item))).map((item) => ({ from, item })));
    if (!others.length) return;
    const files = await touched();
    const moved = await Promise.all(others.map(async ({ from, item }) => files.has(item.path) && (await this.isMoved(from, item, fork, head))));
    const came: Adopted[] = [];
    for (const { from, item } of others.filter((_, i) => moved[i]).sort((a, b) => b.item.at - a.item.at)) {
      if (has(item) || came.some((one) => one.path === item.path)) continue;
      came.push(structuredClone(item));
      this.log(`stack: a commit moved from ${from} to ${branch} brought ${item.path} as it was taken from ${item.user}`);
    }
    if (!came.length) return;
    const entry = this.branch(branch);
    entry.adopted = [...entry.adopted, ...came].sort((a, b) => a.path.localeCompare(b.path));
    this.save();
  }

  /** Whether all that a commit of the branch `from`, with this version in it, had made of the file is in `head`, by a commit made in this checkout. */
  private async isMoved(from: string, item: Adopted, fork: string, head: string): Promise<boolean> {
    const [root, path, first, last] = [this.repo.root, item.path, item.before[0], item.before.at(-1)];
    const taken = this.snapshot(item.baseHash);
    const main = item.fork ? await fileAt(root, item.fork, path) : null;
    const previous = last ? this.snapshot(last.baseHash) : main;
    if (!item.fork || taken === null || (last && previous === null)) return false;
    const has = (text: string | null): boolean => holds(previous && asFile(previous), taken, text);
    const now = await fileAt(root, head, path);
    if (!has(now)) return false;
    const moves = await headMoves(root, path, item.mark, item.at);
    const [start] = first ? await headMoves(root, path, first.mark, first.at) : moves;
    // Not known what the file was before anything was taken.
    if (!start || start.what) return false;
    const steps = await fileSteps(root, fork, head, path);
    const brought = steps.find(({ after }) => has(after))?.commit;
    // On a teammate's own branch it came by a commit of theirs, whatever was put on top of it here.
    if (!moves.some(({ commit, what }) => commit === brought && /^(commit|cherry-pick|rebase)/.test(what))) return false;
    let on = from;
    for (const { what, text } of moves.slice(1)) {
      on = /^checkout: moving from \S+ to (\S+)$/.exec(what)?.[1] ?? on;
      if (on !== from || !has(text) || landedScore(start.text, text ?? GONE, now) < 1) continue;
      // Where only a part of the version was committed, a merge from it would take the rest out of main.
      if (text === null || (await mergeFile(text, main ?? '', taken, ['--ours'])).merged === text) return true;
    }
    return false;
  }

  // ---- the texts ------------------------------------------------------------------------------

  /** Where a snapshot is kept on disk: a plain file, readable by this user only. */
  snapshotPath(hash: string): string {
    return join(this.snapshots, isSnapshotHash(hash) ? hash : 'none');
  }

  /** The exact text a hash names; null when this checkout does not hold it. */
  snapshot(hash: string): string | null {
    try {
      const text = readFileSync(this.snapshotPath(hash), 'utf8');
      return snapshotHash(text) === hash ? text : null;
    } catch {
      return null;
    }
  }

  /** A version and those below it, the lowest first; null when one of them is gone from this disk. */
  versions(under: readonly string[], hash: string): string[] | null {
    const texts = [...under, hash].map((name) => this.snapshot(name));
    return texts.every((text) => text !== null) ? texts : null;
  }

  private keep(text: string, changes?: FileWrite[]): string {
    const hash = snapshotHash(text);
    if (this.snapshot(hash) !== null) return hash;
    const file = this.snapshotPath(hash);
    if (changes) {
      if (!changes.some((change) => change.file === file)) changes.push({ file, text, mode: 0o600 });
    } else {
      mkdirSync(this.snapshots, { recursive: true, mode: 0o700 });
      writeFileSync(file, text, { mode: 0o600 });
    }
    return hash;
  }

  // ---- what this branch took -------------------------------------------------------------------

  /** One for each file, or for a file deleted here one for each teammate whose version was taken. */
  adopted(branch: string): readonly Adopted[] {
    const undone = this.undone.get(branch);
    return undone?.size ? this.current(branch).filter((item) => !undone.has(item.path)) : this.current(branch);
  }

  /** The same with the files whose adoption is undone in the working tree. */
  current(branch: string): readonly Adopted[] {
    const back = this.back.get(branch);
    return back?.size ? this.recorded(branch).map((item) => back.get(item) ?? item) : this.recorded(branch);
  }

  /** The versions taken last, whatever git has put back since. */
  recorded(branch: string): readonly Adopted[] {
    return this.branches.get(branch)?.adopted ?? [];
  }

  /**
   * The files taken that git put back as they are on main (a reset, a stash, a checkout), and those it put back at
   * a version taken earlier. For as long as they are, this branch is not built on them, or on that one. The record
   * stays, because `git stash pop` brings them back.
   */
  setUndone(branch: string, paths: ReadonlySet<string>, back: ReadonlyMap<Adopted, Adopted>, guessed: ReadonlySet<string>, proven: ReadonlySet<string>): void {
    this.undone.set(branch, paths);
    this.back.set(branch, back);
    this.guessed.set(branch, guessed);
    this.proven.set(branch, proven);
  }

  isProven(branch: string, path: string): boolean {
    return this.proven.get(branch)?.has(path) ?? false;
  }

  isGuess(branch: string, path: string): boolean {
    return this.guessed.get(branch)?.has(path) ?? false;
  }

  /** What teammates are told: a version that may only look as if it was undone counts as built on, so that they are told which lines of theirs are missing. */
  told(branch: string): readonly Adopted[] {
    return this.adopted(branch).map((item) => (this.isGuess(branch, item.path) && this.recorded(branch).find((entry) => entry.path === item.path && entry.from === item.from)) || item);
  }

  /** What a scan saw: the file exactly as at a version taken earlier (its `baseHash`), or, with '', no more so. */
  saw(item: Adopted, version: string): void {
    if (item.seen === version) return;
    item.seen = version;
    this.save();
  }

  /** What a scan saw: the file as main has it, where it was `text` before; or, with null, that or the version here again. */
  leave(item: Adopted, text: string | null): void {
    item.left = text === null ? '' : this.keep(text);
    this.save();
  }

  /**
   * Install the merged files and their snapshots together. Publish the new stack only after all writes succeed.
   * `text` null leaves the file as it is; `remove` deletes it (their version has no such file: `snapshot` is GONE).
   * `beside`: of a file deleted here, what was taken from others stays: a deletion can be built on several.
   * `yours`: uncommitted lines of this checkout went with the version before. Whoever has them back put them there, not git: they are a change of its own,
   * on top of that version `without` them when the whole file was put back (`git show` of the copy), and not a removal of what this one brings.
   * Where they do not come apart that version stays as it is: they go once more with the next one, and it is said once more.
   */
  adopt(branch: string, from: string, user: string, fork: string, files: { path: string; text: string | null; remove?: boolean; snapshot: string; onFork: string; under?: string[]; added: boolean; beside?: boolean; original?: string | null; own?: string; without?: string; yours?: object }[], theirBranch = '', mark: string | null = null): void {
    const entry = this.branches.get(branch) ?? { adopted: [], served: [], past: [] };
    const changes: FileWrite[] = [];
    for (const { path, text, remove } of files) {
      if (remove) changes.push({ file: join(this.repo.root, path), text: null });
      else if (text !== null) changes.push({ file: join(this.repo.root, path), text });
    }
    const taking = new Map(files.map((file) => [file.path, file]));
    const back = this.back.get(branch);
    const stays = (item: Adopted): boolean => !taking.has(item.path) || (taking.get(item.path)?.beside === true && item.from !== from);
    const at = Date.now();
    const taken = files.map(({ path, text, remove, snapshot, onFork, under = [], added, original, own, without, yours }) => {
      const hash = this.keep(snapshot, changes);
      const baseHash = onFork === snapshot ? hash : this.keep(onFork, changes);
      const written = remove || (text !== null && (original == null || textHash(original) !== textHash(text)));
      const split = (item: Adopted): Adopted[] => (!yours || !item.own ? [item] : snapshot === GONE ? [] : [item.without ? { ...item, baseHash: item.without, own: '', without: '' } : item]);
      // The one that stood here last: where git had put an earlier one back, that one.
      const old = entry.adopted.filter((item) => item.path === path && !stays(item)).flatMap((item) => [...item.before, { ...item, before: [] }, ...(back?.has(item) ? [back.get(item) as Adopted] : [])]).flatMap(split);
      // Nothing came into the file: what git did to it since the version before was taken still counts.
      const since = old.findLast((item) => item.from === from);
      const before = old.filter((item, i) => item.baseHash !== baseHash && old.findLastIndex((other) => other.baseHash === item.baseHash) === i);
      // Taken once more while the file is away: the first time took it from the disk.
      const was = original === null && since?.baseHash === baseHash ? since.was : original == null || !written || (yours && (snapshot === GONE || old.at(-1)?.baseHash === baseHash)) ? '' : textHash(original);
      return { path, hash, baseHash, from, user, at, added, fork, under: under.map((version) => this.keep(version, changes)), branch: theirBranch, before: before.slice(-MAX_REPLACED).map((item, i) => (i || before.length <= MAX_REPLACED ? item : { ...item, was: '' })), was, anew: was !== '' && original !== null && this.undone.get(branch)?.has(path) === true && !this.isGuess(branch, path), mark: written ? mark : (since?.mark ?? mark), seen: '', own: own ? this.keep(own, changes) : '', without: without === undefined ? '' : this.keep(without, changes), left: '' };
    });
    const adopted = [...taken, ...entry.adopted.filter(stays)].sort((a, b) => a.path.localeCompare(b.path));
    this.persist(new Map(this.branches).set(branch, { ...entry, adopted }), changes);
    // Not undone any more, also when the next look at the files fails: a board that does not name them says that nothing was taken (#639).
    this.undone.set(branch, new Set([...(this.undone.get(branch) ?? [])].filter((path) => !taking.has(path))));
  }

  /** What still waits for main, as it is on a newer `fork`: what came to main meanwhile is nobody's change here. */
  refork(branch: string, fork: string, files: { path: string; from: string; hash: string; text: string; under: string[]; before: (string | null)[]; without?: string | null }[]): void {
    this.remember(branch, fork);
    const back = this.back.get(branch);
    for (const { path, from, hash, text, under, before, without } of files) {
      const is = (item?: Adopted): boolean => item?.path === path && item.from === from && item.hash === hash;
      const item = this.branches.get(branch)?.adopted.find((entry) => is(entry) || is(back?.get(entry)));
      const seen = item?.before.findIndex((old) => old.baseHash === item.seen) ?? -1;
      if (item) Object.assign(item, is(item) ? {} : back?.get(item), { ...(before[seen] == null ? {} : { seen: this.keep(before[seen]) }), before: item.before.map((old, i) => (before[i] == null ? old : { ...old, fork, without: '', baseHash: this.keep(before[i]) })), fork, without: without == null ? '' : this.keep(without), baseHash: this.keep(text), under: under.map((version) => this.keep(version)) });
    }
    this.save();
  }

  /** Stop treating these files as someone else's: from here on they count as this branch's own changes. */
  drop(branch: string, paths: readonly string[] | 'all'): string[] {
    const entry = this.branches.get(branch);
    if (!entry) return [];
    const items = entry.adopted.filter((item) => paths === 'all' || paths.includes(item.path));
    const gone = items.map((item) => item.path);
    if (gone.length === 0) return [];
    this.dropped = [...this.dropped, ...items.map((item) => droppedKey(branch, item))].slice(-MAX_DROPPED);
    for (const part of [entry, ...entry.past]) part.adopted = part.adopted.filter((item) => !gone.includes(item.path));
    this.save();
    return gone;
  }

  /** The versions of the file taken on any branch here. git can have one on disk where nothing is known of it, as on a detached HEAD. */
  takenAnywhere(branch: string, path: string): Adopted[] {
    return [...this.branches.values()].flatMap(({ adopted }) => adopted.filter((item) => item.path === path && !this.dropped.includes(droppedKey(branch, item))).flatMap((item) => [item, ...item.before]));
  }

  // ---- what this branch gave -------------------------------------------------------------------

  served(branch: string): readonly Served[] {
    return this.branches.get(branch)?.served ?? [];
  }

  /** The commit of main under a version that other branches here gave, or this one before main came in, and those branches. Empty when this one gave it, or when that is unknown. */
  givenElsewhere(branch: string, path: string, hash: string): { fork: string; by: string[] } {
    const is = (item: Served): boolean => item.path === path && item.hash === hash;
    if (this.served(branch).some(is)) return { fork: '', by: [] };
    const given = [...this.branches].flatMap(([by, entry]) => [entry, ...entry.past].flatMap((part) => part.served.filter(is).map(({ fork }) => ({ by, fork }))));
    return { fork: given[0]?.fork ?? '', by: [...new Set(given.map(({ by }) => by))] };
  }

  /** A teammate took this version of a file to build on. Returns its hash. */
  serve(branch: string, to: string, user: string, path: string, text: string, under: string[] = [], fork = ''): string {
    const entry = this.branch(branch);
    const hash = this.keep(text);
    const same = entry.served.find((item) => item.to === to && item.path === path && item.hash === hash);
    if (same) Object.assign(same, { at: Date.now(), under, fork });
    else entry.served.push({ path, hash, to, user, at: Date.now(), confirmedAt: 0, branch: '', under, fork });
    // Only the latest few versions given to that teammate for that file are worth keeping.
    const versions = entry.served.filter((item) => item.to === to && item.path === path).sort((a, b) => b.at - a.at);
    for (const old of versions.slice(MAX_SERVED_VERSIONS)) entry.served.splice(entry.served.indexOf(old), 1);
    this.save();
    return hash;
  }

  /**
   * Their board says their branch is built on these versions. Returns the files
   * for which that is news; a version this checkout never gave is ignored.
   */
  confirm(branch: string, to: string, files: readonly { path: string; hash: string }[], theirBranch: string): string[] {
    const entry = this.branches.get(branch);
    if (!entry) return [];
    const news: string[] = [];
    let changed = false;
    for (const file of files) {
      const given = entry.served.find((item) => item.to === to && item.path === file.path && item.hash === file.hash);
      if (!given) continue;
      const latest = entry.served.filter((item) => item.to === to && item.path === file.path).sort((a, b) => b.confirmedAt - a.confirmedAt)[0];
      if (latest === given && given.confirmedAt > 0 && given.branch === theirBranch) continue;
      if (latest !== given || given.confirmedAt === 0) news.push(file.path);
      Object.assign(given, { confirmedAt: Date.now(), branch: theirBranch });
      changed = true;
    }
    if (changed) this.save();
    return news;
  }

  /** For each file a teammate's branch is known to be built on: the version it was built on. */
  builders(branch: string): Served[] {
    const latest = new Map<string, Served>();
    for (const item of this.served(branch)) {
      if (item.confirmedAt === 0) continue;
      const key = `${item.to}|${item.path}`;
      if ((latest.get(key)?.confirmedAt ?? 0) < item.confirmedAt) latest.set(key, item);
    }
    return [...latest.values()];
  }

  /** What this branch had before `main` came in, to be found again if that is given up: see `giveUp`. */
  private remember(branch: string, main: string, served: Served[] = []): void {
    const entry = this.branches.get(branch);
    if (!entry) return;
    const last = entry.past.at(-1);
    if (last?.main === main) last.served.push(...served);
    else entry.past = [...entry.past, { main, at: Date.now(), adopted: structuredClone(entry.adopted), served }].slice(-MAX_PAST);
  }

  /** The commits of main whose coming in changed what is kept of this branch, the oldest first. */
  cameIn(branch: string): string[] {
    return this.branches.get(branch)?.past.map((item) => item.main) ?? [];
  }

  /** The last of `cameIn` was given up (`git reset`): what was taken and given is as it was before, with what was taken since. */
  giveUp(branch: string): void {
    const entry = this.branches.get(branch);
    const past = entry?.past.pop();
    if (!entry || !past) return;
    const same = (a: Adopted, b: Adopted): boolean => a.path === b.path && a.from === b.from && a.hash === b.hash;
    const since = entry.adopted.filter((item) => !past.adopted.some((old) => same(old, item)));
    const replaced = (old: Adopted): Adopted | undefined => since.find((item) => item.path === old.path && item.at > past.at);
    for (const old of past.adopted) {
      const item = replaced(old);
      if (item) item.before = [...old.before, { ...old, before: [] }, ...item.before.filter((one) => one.hash !== old.hash && !old.before.some((other) => other.hash === one.hash))].slice(-MAX_REPLACED);
    }
    entry.adopted = [...past.adopted.filter((old) => !replaced(old)), ...since].sort((a, b) => a.path.localeCompare(b.path));
    entry.served.push(...past.served.filter((old) => !entry.served.some((item) => item.to === old.to && item.path === old.path && item.hash === old.hash)));
    this.save();
  }

  /** Forget versions that are part of `main` now, which has just come in, on either side. */
  settle(branch: string, main: string, done: readonly { path: string; hash: string }[]): void {
    const entry = this.branches.get(branch);
    if (!entry || !done.length) return;
    const is = (item: { path: string; hash: string }) => done.some((file) => file.path === item.path && file.hash === item.hash);
    // Theirs is on main; what this branch made of it and gave on to a third is not yet.
    const back = this.back.get(branch);
    const [kept, gone]: [Adopted[], Adopted[]] = [[], []];
    for (const item of entry.adopted) (is(item) || is(back?.get(item) ?? item) ? gone : kept).push(item);
    const below = new Set(gone.map((item) => item.path));
    const paths = new Set(done.map((file) => file.path));
    const stays = (item: Served): boolean => !paths.has(item.path) || (below.has(item.path) && !is(item));
    this.remember(branch, main, entry.served.filter((item) => !stays(item)));
    entry.adopted = kept;
    entry.served = entry.served.filter(stays);
    this.save();
  }

  // ---- the base this branch's own changes are measured against ------------------------------------

  /**
   * `fork` with the files this branch took replaced by the versions taken: a
   * commit of coop's own, outside every branch. Against it, "what this checkout
   * changed" is its own work and not the teammate's. `fork` itself when the
   * branch builds on nobody.
   */
  async effectiveBase(branch: string, fork: string): Promise<string> {
    const taken = this.adopted(branch);
    const ref = `refs/coop/base/${refPart(branch)}`;
    if (taken.length === 0) {
      // Also once per run of the daemon: the ref may be left from a run that ended before it could be removed.
      if (this.bases.delete(branch) || !this.cleared.has(branch)) await setRef(this.repo.root, ref, null);
      this.cleared.add(branch);
      return fork;
    }
    const key = `${fork}|${taken.map((item) => `${item.path}:${item.baseHash}`).join('|')}`;
    const cached = this.bases.get(branch);
    if (cached?.key === key) return cached.commit;
    const files = new Map<string, string | null>();
    for (const item of taken) {
      if (files.has(item.path)) continue;
      const text = this.snapshot(item.baseHash);
      if (text !== null) files.set(item.path, asFile(text));
      else this.log(`the version of ${item.path} taken from ${item.user} is gone from this checkout: it counts as your own change now`);
    }
    const commit = await commitWithFiles(this.repo.root, fork, files, `coop: what ${branch} is built on (main, with ${files.size} file(s) of a teammate's unmerged work)`, join(stateDir(this.repo), 'base.index'));
    if (!commit) {
      this.log(`could not write the base of ${branch}: its changes are measured against main`);
      return fork;
    }
    // The ref keeps the commit from being collected; it is never pushed or fetched.
    await setRef(this.repo.root, ref, commit);
    this.bases.set(branch, { key, commit });
    return commit;
  }
}

// ---- has a snapshot become part of a commit? -----------------------------------------------------

const lineCounts = (text: string | null): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const raw of (text ?? '').split('\n')) {
    const line = raw.trim();
    // Lines that are everywhere say nothing about whose work is there.
    if (line.length < 2) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
};

/** What `to` has more of than `from`, line by line, wherever in the file. */
const more = (from: Map<string, number>, to: Map<string, number>): Map<string, number> => {
  const extra = new Map<string, number>();
  for (const [line, count] of to) {
    const added = count - (from.get(line) ?? 0);
    if (added > 0) extra.set(line, added);
  }
  return extra;
};

const size = (counts: Map<string, number>): number => [...counts.values()].reduce((sum, count) => sum + count, 0);
const both = (a: Map<string, number>, b: Map<string, number>): Map<string, number> => new Map([...a].flatMap(([line, count]) => (b.has(line) ? [[line, Math.min(count, b.get(line) as number)] as const] : [])));
const shared = (a: Map<string, number>, b: Map<string, number>): number => size(both(a, b));

/**
 * How much of what a snapshot changed in a file, against `fork`, is also in
 * `target`: 0 when none of it is, 1 when all of it is. It looks at content and
 * not at history, so it holds when their branch was squashed or rebased on its
 * way to main. `null` stands for "the file does not exist there".
 */
export function landedScore(fork: string | null, snapshot: string, target: string | null): number {
  // A deletion landed when the file is gone, and only then.
  if (snapshot === GONE) return target === null ? 1 : 0;
  if (target === snapshot) return 1;
  if (target === null || target === fork) return 0;
  const [before, taken, now] = [lineCounts(fork), lineCounts(snapshot), lineCounts(target)];
  const added = more(before, taken);
  const removed = more(taken, before);
  const total = size(added) + size(removed);
  // Counts miss reorders, indentation and short lines. For those changes
  // only the exact match above establishes that the snapshot landed.
  if (total === 0) return 0;
  return (shared(added, more(before, now)) + shared(removed, more(now, before))) / total;
}

/**
 * The same for the last of several versions made one from the other, the lowest first. Its own change has to be
 * there too: most of its lines can be on main because the version below landed, and merging against it would then undo the rest.
 */
export function landedShare(fork: string | null, versions: readonly string[], target: string | null): number {
  const [below, top] = [versions.at(-2), versions.at(-1) as string];
  return Math.min(landedScore(fork, top, target), below === undefined ? 1 : landedScore(asFile(below), top, target));
}

/**
 * Whether `result` has a line of `version` again that `text` had taken out: `main` moved it, or, which looks the same, both took it out and `main` added an equal one.
 * Of a line that `base`, which they were merged from, has too, what `main` has more of is anybody's.
 */
export function cameBack(base: string | null, version: string, text: string, main: string, result: string): boolean {
  const [out, added] = [more(lineCounts(text), lineCounts(version)), more(new Map([...lineCounts(version), ...lineCounts(base)]), lineCounts(main))];
  return [...more(lineCounts(text), lineCounts(result))].some(([line, count]) => out.has(line) && count > (added.get(line) ?? 0));
}

/** Whether a merge added a block of `main` that this side had too: of half or more of the lines in it that `fork` lacks and that are not only brackets, `result` has more than `main`. One of a line or two can be anybody's, and counts right beside the same only, or when both lines are new and each side had them once. `diff`: git's from this side to `result`, without context. */
export function putTwice(fork: string | null, main: string, result: string, diff: string): boolean {
  const [before, now] = [lineCounts(fork), lineCounts(result)];
  const again = more(lineCounts(main), now);
  return diff.split(/^@@[^\n]*\n/m).slice(1).some((hunk) => {
    const block = hunk.replace(/^-.*\n?|^\+/gm, '');
    const fresh = [...lineCounts(block).keys()].filter((line) => /[\p{L}\d]/u.test(line) && !before.has(line));
    if (!fresh.length || fresh.filter((line) => again.has(line)).length * 2 < fresh.length) return false;
    // A line that is also taken out there is one that somebody put a check around.
    if ([...hunk.matchAll(/^-\s*(\S.+)/gm)].some(([, line = '']) => block.includes(line.trim()))) return false;
    return lineCounts(block).size > 2 || (fresh.length > 1 && fresh.every((line) => again.has(line) && now.get(line) === 2)) || result.includes(block + block);
  });
}

/**
 * A teammate's `version` on `fork`, a newer main. An earlier part of it can be there under another commit: `twice` when git puts that in again, and calls it no conflict (#270).
 * `landed`, asked for when git refuses or does that: what of theirs is on `fork` for sure (`landedWhole`), and so the base. Null when that is not known.
 */
export async function onNewerMain(ancestor: string | null, fork: string, version: string, flags: string[] | null, landed: () => Promise<string | null> = async () => null): Promise<{ conflicts: number; merged: string; twice: boolean }> {
  const from = async (base: string): Promise<{ conflicts: number; merged: string; twice: boolean }> => {
    const result = await mergeFile(fork, base, version, flags);
    return { ...result, twice: !result.conflicts && putTwice(ancestor, fork, result.merged, await diffTexts(version, result.merged)) };
  };
  const result = ancestor === null ? { conflicts: 1, merged: '', twice: false } : await from(ancestor);
  const base = result.conflicts || result.twice ? await landed() : null;
  return base === null ? result : from(base);
}

/**
 * The newest of a teammate's `own` commits of a file (the oldest first) whose text main's commits (`steps`) brought there and nothing else: an earlier pull
 * request of theirs, and what `version` was made from (#277). Null when that cannot be told: a review changed it on its way, or it is not whole on `fork` any more.
 */
export async function landedWhole<T extends { after: string | null }>(ancestor: string | null, fork: string, version: string, own: readonly T[], steps: readonly { before: string | null; after: string | null }[]): Promise<T | null> {
  let [text, at] = [ancestor, -1];
  for (const { before, after } of steps) {
    // The same commit on the main they started from: without what others changed there meanwhile.
    const alone = after === null ? null : await mergeFile(text ?? '', before ?? '', after).catch(() => null);
    const next = alone && !alone.conflicts ? own.findIndex((step, i) => i > at && step.after === alone.merged) : -1;
    if (next >= 0) [text, at] = [own[next]?.after ?? null, next];
  }
  if (text === null || at < 0 || landedScore(ancestor, text, fork) < 1 || landedScore(text, version, fork) > 0) return null;
  // With most of it gone from theirs, that may be of another branch: as the base it would go from main too.
  return landedScore(ancestor, text, version) < LANDED ? null : (own[at] ?? null);
}

/** Whether every line that `target` added to `fork`, or removed from it, is one that some of `versions` added or removed. */
export function madeOf(fork: string | null, versions: readonly string[], target: string | null): boolean {
  if (target === null) return false;
  const [before, now] = [lineCounts(fork), lineCounts(target)];
  const within = (change: (text: Map<string, number>) => Map<string, number>): boolean => {
    const theirs = versions.map((version) => change(lineCounts(version)));
    return [...change(now)].every(([line, count]) => count <= theirs.reduce((sum, lines) => sum + (lines.get(line) ?? 0), 0));
  };
  return within((text) => more(before, text)) && within((text) => more(text, before));
}

/**
 * The newest of a branch's own `versions` (the newest first) that a commit of the target brought there, or the rest of it, and nothing else:
 * an earlier pull request of that branch (#274). `steps`: what each commit of the target made of the file. Null when there is none, or when
 * the target had, then or later, what `given` is more than that one: then it may be what a teammate made of `given`.
 */
export async function landedAlone(fork: string | null, versions: readonly string[], given: string, steps: readonly { before: string | null; after: string | null }[]): Promise<string | null> {
  for (const version of versions) {
    const brought = await Promise.all(
      steps.map(async ({ before, after }) => {
        // More of it is there than before: a commit that only takes a line of somebody else out brings nothing.
        if (landedScore(fork, version, after) <= landedScore(fork, version, before) || !madeOf(fork, [version, before ?? ''], after)) return false;
        // Lines are counted wherever they are: of a moved block, or of an equal line elsewhere, only git's merge tells that it is not there.
        const merges = await Promise.all([before, after].map((text) => mergeFile(text ?? '', fork ?? '', version).catch(() => null)));
        return merges.some((merge) => merge?.merged === after);
      }),
    );
    const at = brought.indexOf(true);
    if (at < 0) continue;
    if (version === given) return null;
    // Of lines that were only moved or indented there is no share: then it is the text that needs fewer changes.
    const far = async (text: string, after: string | null): Promise<number> => (await diffTexts(text, after ?? '')).split(/^[-+]/m).length;
    const moved = madeOf(version, [], given);
    for (const { after } of steps.slice(at)) if (moved ? (await far(given, after)) < (await far(version, after)) : landedScore(version, given, after) >= LANDED) return null;
    return version;
  }
  return null;
}

/**
 * Whether nothing of what `taken` made of `fork` is left in `text`, and what it had replaced is back. Where it only added lines,
 * the text says as much of someone who rewrote them all: then it takes that git was seen to go back (`reset`).
 * `away`: a deletion had taken the file from this disk. One that stayed beside it was never away, and nothing brought it back.
 * `into`: see `remains`.
 */
export function isUndone(fork: string | null, taken: string, text: string | null, reset = false, away = false, into?: string): boolean {
  if (text === asFile(taken)) return false;
  if (text === fork) return true;
  if (text === null || fork === null) return false;
  // With more than half of its lines back it is that file, changed since: of a new one under its name there are fewer (#283).
  if (taken === GONE) return away && shared(lineCounts(fork), lineCounts(text)) * 2 > size(lineCounts(fork));
  const { replaced, back, kept } = remains(fork, taken, text, into);
  return (replaced > 0 || reset) && back === replaced && kept === 0;
}

/** Whether `text` has something of what `taken` made of `before`: a line it added or, where it added none, one it removed gone. `into`: see `remains`. */
export function holds(before: string | null, taken: string, text: string | null, into?: string): boolean {
  if (text === asFile(taken)) return true;
  if (text === null || taken === GONE) return false;
  const { replaced, back, kept } = remains(before ?? '', taken, text, into);
  return kept > 0 || (back < replaced && size(more(lineCounts(before), lineCounts(taken))) === 0);
}

/**
 * Who took a version out of a file, by what HEAD's reflog lists since it was taken (see `headMoves`): `git` when HEAD was moved
 * from a commit that has it to one that does not; `reset` when that was a reset, or it was in no commit yet: the files may have
 * gone back or not (`--soft`, unstaging); `hand` when a commit was made without it after one that has it. Null when nothing tells.
 */
export function tookOut(moves: readonly { what: string; text: string | null }[], has: (text: string | null) => boolean): { by: 'git' | 'reset' | 'hand'; text: string | null } | null {
  let at: 'disk' | 'commit' | 'gone' = 'disk';
  let out: ReturnType<typeof tookOut> = null;
  for (const [i, { what, text }] of moves.entries()) {
    // On the way of a rebase HEAD is on main, and then on each commit of the branch: only where it ends counts.
    if (/^(rebase|pull) .*?\((?!finish)\w+\): /.test(what)) continue;
    if (has(text)) [at, out] = ['commit', null];
    // The first says where HEAD was.
    else if (!i || at === 'gone' || out) continue;
    else if (/^reset:/.test(what)) out = { by: 'reset', text };
    // What is in no commit is taken along to the other branch.
    else if (/^(checkout:|branch: Reset to )/.test(what)) out = at === 'commit' ? { by: 'git', text } : null;
    else if (at === 'commit') [at, out] = ['gone', { by: 'hand', text }];
    else if (/^commit/.test(what) && text !== moves[i - 1]?.text) at = 'gone';
  }
  return out;
}

/**
 * Of a version that is taken, the lines that this checkout had written too: from then on they count as the teammate's, and go when theirs go.
 * `had`: those of the version it was built on until now. The file is `mine` here, made from `base`. Each as often as this checkout has it without
 * the teammate's: both write a `});` of their own, and one of them going is no line lost.
 */
export function alsoOwn(had: string | null, base: string | null, mine: string, theirs: string): string {
  const [before, here, there] = [lineCounts(base), lineCounts(mine), lineCounts(theirs)];
  const own = both(lineCounts(had), here);
  const lines = new Set([...both(own, there).keys(), ...both(more(before, here), more(before, there)).keys()]);
  return [...lines].flatMap((line) => Array<string>(own.get(line) ?? here.get(line) ?? 0).fill(line)).join('\n');
}

/** How many of those lines (`had`) go from the file here with `result` in its place, and are in no commit: `head` is the file in the last one. */
export const ownLost = (had: string | null, mine: string, result: string | null, head: string | null): number =>
  size(both(more(lineCounts(result), both(lineCounts(had), lineCounts(mine))), more(lineCounts(head), lineCounts(mine))));

/** The lines that `side` added to `fork` and `result` lacks. */
const lostLines = (fork: string | null, side: string, result: string): Map<string, number> => both(more(lineCounts(fork), lineCounts(side)), more(lineCounts(result), lineCounts(side)));

/** Whether `result` lacks lines that `side` added to `fork`. */
export const lacks = (fork: string | null, side: string, result: string): boolean => size(lostLines(fork, side, result)) > 0;

/**
 * What one side of a merge loses without a trace of a decision: lines that `side` added to `fork`, that `result` lacks, though
 * `other`, which dropped them, has nothing of what `version`, the base of the merge, made of the one before it (`previous`).
 * `other` may never have been made from it. `diff`, asked for when it is needed, is git's from `version` to `result`: a line with another in its place was rewritten.
 * `steps`, for this branch's lines: the file as each commit of main left it. A line that was never in it counts though it was rewritten: a reviewer may have done it.
 */
export async function lostInMerge(fork: string | null, previous: string | null, version: string, side: string, other: string, result: string, diff: () => Promise<string>, steps?: () => Promise<(string | null)[]>): Promise<string[]> {
  const lost = lostLines(fork, side, result);
  // What main brought to both versions is no sign of either.
  const fresh = [...more(lineCounts(previous), lineCounts(version))].filter(([line]) => more(lineCounts(fork), lineCounts(version)).has(line));
  const kept = more(lineCounts(fork), lineCounts(other));
  // One or two of them can be there by chance, such as `return None`.
  if (!size(lost) || (fresh.length ? fresh.filter(([line]) => kept.has(line)).length * 2 >= fresh.length : holds(previous, version, other))) return [];
  // A line that comes back as it was before is no rewriting.
  const before = new Map([...lineCounts(previous), ...lineCounts(fork)]);
  const had = (await steps?.())?.map((text) => more(lineCounts(fork), lineCounts(text)));
  return (await diff()).split(/^@@.*$/m).slice(1).flatMap((hunk) => {
    const of = (sign: string): string[] => hunk.split('\n').flatMap((line) => (line[0] === sign && line.slice(1).trim().length > 1 ? [line.slice(1).trim()] : []));
    const removed = of('-');
    const dropped = removed.filter((line) => lost.has(line));
    const rewritten = of('+').filter((line) => !before.has(line)).length - (removed.length - dropped.length);
    return rewritten > 0 ? dropped.filter((line) => had?.every((lines) => !lines.has(line))) : dropped;
  });
}

/**
 * Whether `result` lacks lines of `main` only because of the base it was merged from: git, merging the two sides as they are, keeps
 * those lines, and no commit of this branch (`commits`) had them, so that none took them out. It asks nothing of what coop remembers.
 */
export async function droppedByBase(fork: string | null, mine: string, main: string, result: string, commits: () => Promise<(string | null)[]>): Promise<boolean> {
  const lost = lostLines(fork, main, result);
  if (!size(lost)) return false;
  // Where the two conflict, this branch wrote something of its own there.
  const plain = await mergeFile(mine, fork ?? '', main, ['--ours']);
  const dropped = [...more(lineCounts(result), lineCounts(plain.merged))].filter(([line]) => lost.has(line));
  if (!dropped.length) return false;
  const had = (await commits()).map((text) => more(lineCounts(fork), lineCounts(text)));
  return dropped.some(([line]) => !had.some((lines) => lines.has(line)));
}

/**
 * Of what `taken` made of `fork`: the lines it replaced or removed, how many of them `text` has again, and how many it added that are still there.
 * `into`: the file here as `taken` came into it. What that one lacked already, or had, `taken` did not do here (#517).
 */
const remains = (fork: string, taken: string, text: string, into = fork): { replaced: number; back: number; kept: number } => {
  const [before, theirs, now, then] = [lineCounts(fork), lineCounts(taken), lineCounts(text), lineCounts(into)];
  const [removed, added] = [both(more(theirs, before), more(theirs, then)), both(more(before, theirs), more(then, theirs))];
  return { replaced: size(removed), back: shared(removed, more(theirs, now)), kept: shared(added, more(then, now)) };
};

/** Whether most of the lines of `text` that `without` lacks are among `elsewhere`, what this branch added to other files: they were moved there. */
export function movedAway(text: string, without: string | null, elsewhere: readonly { before: string | null; now: string }[]): boolean {
  const lines = more(lineCounts(without), lineCounts(text));
  const added = new Map<string, number>();
  for (const { before, now } of elsewhere) for (const [line, count] of more(lineCounts(before), lineCounts(now))) added.set(line, (added.get(line) ?? 0) + count);
  return size(lines) > 0 && shared(lines, added) >= LANDED * size(lines);
}

/**
 * Of a file built on `taken`, where some of what that version changed is not there any more and is on `main`. Where
 * lines it had replaced are back, or all it only added is gone, it was undone and nobody's decision: `text` is the file
 * with those places as in `taken`; null when nothing of that version stands, so that it is no base for a merge.
 * Undefined when it was not undone, or that cannot be told. `lost`: `main` has lines of `taken` that a merge still drops,
 * and it may not have been meant.
 */
export async function undonePart(fork: string, taken: string, text: string, main: string, elsewhere: () => Promise<{ before: string | null; now: string }[]>): Promise<{ text?: string | null; lost: boolean }> {
  if (text === taken) return { lost: false };
  const lacking = (from: string): boolean => shared(more(lineCounts(fork), lineCounts(taken)), more(lineCounts(from), lineCounts(main))) > 0;
  if (!lacking(text)) return { lost: false };
  const { replaced, back, kept } = remains(fork, taken, text);
  const undone = back > 0 || (replaced === 0 && kept === 0);
  // Where this branch has the file as it was before `taken`, and only there, this takes `taken`.
  const { merged } = await mergeFile(text, fork, taken, ['--ours']);
  const again = more(lineCounts(text), lineCounts(merged));
  if (size(again) === 0) return { lost: undone };
  // One line more of a kind than they had: it was moved within the file.
  const twice = shared(again, more(lineCounts(taken), lineCounts(merged))) > 0;
  if (!undone || twice || movedAway(merged, text, await elsewhere())) return { lost: true };
  return kept === 0 ? { text: null, lost: false } : { text: merged, lost: lacking(merged) };
}

/** From this share on, a snapshot counts as part of the commit. */
export const LANDED = 0.6;

/**
 * Whether `text` has in it what a commit made of a file. The lines it added must be there: that the lines it
 * removed are gone says nothing, because `text` may have rewritten them its own way. `share`: how many of them.
 */
export function carries(before: string | null, after: string | null, text: string | null, share = LANDED): boolean {
  if (text === after) return true;
  if (text === null || after === null) return false;
  const [was, now] = [lineCounts(before), lineCounts(text)];
  const added = more(was, lineCounts(after));
  return shared(added, more(was, now)) >= share * Math.max(1, size(added)) && landedScore(before, after, text) >= LANDED;
}

// ---- what a file needs of the other files someone changed -----------------------------------------

/**
 * The module names a source text imports, by the look of it: `from '...'`,
 * `import '...'`, `import('...')`, `require('...')`. Coarse on purpose: a name
 * found in a comment costs nothing, because only files the teammate changed
 * are ever looked for. In Python: `import a.b`, `from .a import b`, where `b`
 * may be a module of its own.
 */
export function importSpecifiers(text: string, python = false): string[] {
  const found = new Set<string>();
  if (python) {
    const code = text.replace(/#.*/g, '').replace(/\\\r?\n/g, ' ');
    const names = (list: string): string[] => list.split(',').map((item) => item.trim().split(/\s/, 1)[0] as string).filter(Boolean);
    for (const [, from, several, some, modules] of code.matchAll(/(?:^|[:;])[ \t]*(?:from[ \t]*([^\s:;]+)[ \t]*import\b[ \t]*(?:\(([^)]{0,9999})\)|([^\n;]+))|import[ \t]+([^\n;]+))/gm)) {
      if (!from) for (const name of names(modules as string)) found.add(pythonModule(name));
      else {
        found.add(pythonModule(from));
        for (const name of names(several ?? some ?? '')) found.add(`${pythonModule(from)}/${name}`);
      }
    }
    return [...found];
  }
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|@import\s+(?:url\(\s*)?)(['"])([^'"\n]{1,300})\1/g;
  for (const match of text.matchAll(pattern)) found.add(match[2] as string);
  return [...found];
}

/**
 * The same for a Go file, whose imports name folders and which needs no import for the files next to it: of what someone
 * changed (`lights`), the files of those packages where they changed a declaration whose name is in `text`. A declaration
 * moved to `text` is one of them, and has to go where it was. All of a package that is imported for its effect only.
 */
export function goNeeds(path: string, text: string, lights: readonly Light[], aliases: Aliases): string[] {
  const words = new Set(text.match(/[\p{L}_][\p{L}\p{N}_]*/gu));
  const own = packageFolder(path);
  const folders = new Set<string | null>([own]);
  const whole = new Set<string | null>();
  for (const [, name, from] of text.matchAll(/^[ \t]*(?:import[ \t]*\(?[ \t]*)?([\p{L}_.][\p{L}\p{N}_]*[ \t]+)?["`]([^"`\s]+)["`][ \t]*(?:[;)/].*)?\r?$/gmu)) {
    const folder = goPackage(path, from as string, aliases.modules);
    folders.add(folder);
    if (name?.trim() === '_') whole.add(folder);
  }
  return lights
    .filter((light) => {
      const folder = packageFolder(light.path);
      if (light.kind !== 'edit' || !light.path.endsWith('.go') || light.path === path || !folders.has(folder)) return false;
      if (light.path.endsWith('_test.go') && (folder !== own || !path.endsWith('_test.go'))) return false;
      const names = light.symbols;
      return !names || names.length >= LIMITS.maxSymbols || whole.has(folder) || names.some((name) => words.has(name.slice(name.lastIndexOf('.') + 1)));
    })
    .map((light) => light.path);
}

/**
 * The same for a Java or C# file: of what someone changed, the files of the types whose name is in `text`. In Java only
 * those in the folder of its own package or of one it imports; in C# no path tells the namespace.
 */
export function typeNeeds(path: string, text: string, lights: readonly Light[]): string[] {
  const words = new Set(text.match(/[\p{L}_][\p{L}\p{N}_]*/gu));
  const packages = path.endsWith('.java') ? [...text.matchAll(/^[ \t]*(?:package|import(?:[ \t]+static)?)[ \t]+([\p{L}\p{N}_.]+)/gmu)].map((match) => `/${(match[1] as string).replace(/\.(\p{Lu}.*)?$/u, '').replaceAll('.', '/')}`) : null;
  return lights
    .filter((light) => {
      if (light.kind !== 'edit' || light.path === path || posix.extname(light.path) !== posix.extname(path)) return false;
      if (packages && !packages.some((folder) => `/${posix.dirname(light.path)}`.endsWith(folder))) return false;
      return [posix.basename(light.path).split('.', 1)[0] as string, ...(light.symbols ?? []).map(rootSymbol)].some((name) => words.has(name));
    })
    .map((light) => light.path);
}

/** The same for a Rust file: the files its paths lead to among `files`, `use` or not. A new one (`added`) needs the module that names it, too. */
export function rustNeeds(path: string, text: string, files: ReadonlySet<string>, aliases: Aliases, added: boolean): string[] {
  const found = new Set<string | null>([...(added ? [resolveAmong(path, 'super', files, aliases)] : [])]);
  const code = text.replace(/\/\/.*/g, '').replace(/\s*::\s*/g, '::');
  for (const [, name] of code.matchAll(/\bmod\s+(\w+)\s*;/g)) found.add(resolveAmong(path, `self::${name}`, files, aliases));
  // `use crate::{store::{self, Loan}, desk}`: what is before a brace is before all that is in it.
  const before: string[] = [];
  for (const [, words = '', brace] of code.matchAll(/((?:\w+::)*\w*)([{}]?)/g)) {
    const whole = (before.at(-1) ?? '') + words;
    // The longest part of it that is a module: `crate::store::Loan::new` is of `crate::store`.
    for (let at = words && whole.includes('::') ? whole : ''; at && brace !== '{'; at = at.slice(0, Math.max(0, at.lastIndexOf('::')))) {
      const file = resolveAmong(path, at, files, aliases);
      if (file) found.add(file);
      if (file) break;
    }
    if (brace === '{') before.push(words.endsWith('::') ? whole : '');
    if (brace === '}') before.pop();
  }
  return [...found].filter((file): file is string => file !== null && file !== path);
}

/** Files that go with `path` by name (`Toolbar.test.tsx`, `Toolbar.css` for `Toolbar.tsx`), among `candidates`. */
export function siblingsOf(path: string, candidates: Iterable<string>): string[] {
  const stem = posix.basename(path).split('.')[0] ?? '';
  const dir = posix.dirname(path);
  if (!stem) return [];
  return [...candidates].filter((other) => other !== path && posix.basename(other).split('.')[0] === stem && (posix.dirname(other) === dir || posix.dirname(other).startsWith(`${dir}/`))).slice(0, LIMITS.maxAdopted);
}
