/**
 * Branches that teammates pushed and that wait to be merged (#314), as this clone has them since its last fetch.
 * Nothing is fetched, and nothing goes over the relay. In doubt a branch is left out: what is told of one must be true.
 */
import { LIMITS, sanitizeUser, text } from '@coop/protocol';
import { commonBase, filesAt, gitResult, gitVersion, leftOut, mergeAttribute } from './git.ts';
import { mergeBranches, mergeFile, trialMerge, type TrialConflict } from './merge.ts';
import { branchName, personName } from './policy.ts';
import { GONE, landedScore } from './stack.ts';

/** `name`: as the board would have it; `spec`: what a git command takes for it; `author`, `at`: of its last commit. */
export type PushedBranch = { name: string; spec: string; tip: string; author: string; at: number } & Looked;
/** Where a branch left main, '' for one that does not count, and the files it changed. */
type Looked = { base: string; files: string[] };

const MAX_BRANCHES = 50;
/** A branch that changed more files than this is left out: their names are kept in memory. */
const MAX_FILES = 5_000;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;
/** What came out last time, by main's commit and the branch's. */
let looked = new Map<string, Looked>();
let version: Awaited<ReturnType<typeof gitVersion>> = null;

/** The branches that wait beside `main`, a commit of the remote branch `mainRef`. `refs`: what `branchRefs` listed. */
export async function pushedBranches(root: string, mainRef: string, main: string, refs: string): Promise<PushedBranch[]> {
  const remote = /^refs\/remotes\/[^/]+\//.exec(mainRef)?.[0] ?? '';
  const names = new Set(refs.split('\n').map((line) => line.split(' ')[0] ?? ''));
  /** Not the main branch, nor one that a merge queue made for a try, nor one that is here under the same name. */
  const counts = (ref: string): boolean => ref.startsWith(remote) && ref !== mainRef && !/^(HEAD|main|master|trunk|develop|dev)$|^gh-readonly-queue\//.test(ref.slice(remote.length)) && !names.has(`refs/heads/${ref.slice(remote.length)}`);
  // Where there is none, git is not asked anything: after each commit here that would fall into the next scans. It would download what a partial clone left out.
  if (!remote || ![...names].some(counts) || (await leftOut(root))) return [];
  const me = /<.+>/.exec((await gitResult(root, ['var', 'GIT_AUTHOR_IDENT'])).stdout.toLowerCase())?.[0];
  if (!me) return [];
  const { stdout } = await gitResult(root, ['for-each-ref', '--sort=-committerdate', `--no-merged=${main}`, '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(authorname)', remote]);
  // The newest of each author come first, then the second of each: one who pushes many, or with a date still to come, hides nobody else's.
  const turns = new Map<string, number>();
  const listed = stdout.split('\n').filter(Boolean).flatMap((line): { turn: number; branch: PushedBranch }[] => {
    const [ref, tip, date, author] = line.split('\0') as [string, string, string, string];
    const [raw, at] = [ref.slice(remote.length), Math.min(Number(date) * 1000, Date.now())];
    if (at < Date.now() - MAX_AGE_MS || !counts(ref)) return [];
    const name = branchName(text(raw, LIMITS.maxBranchLength));
    const turn = (turns.get(author) ?? 0) + 1;
    turns.set(author, turn);
    return [{ turn, branch: { name, spec: name === raw ? ref.slice('refs/remotes/'.length) : tip.slice(0, 12), tip, author: personName(sanitizeUser(author)), at, base: '', files: [], ...looked.get(main + tip) } }];
  });
  const beside = listed.sort((a, b) => a.turn - b.turn).slice(0, MAX_BRANCHES).map(({ branch }) => branch);
  // One that git has too much to say of, or cannot read, is left out, and not the others with it.
  const lookAt = (some: PushedBranch[]): Promise<void> =>
    look(root, main, some, me).catch(async () => {
      for (const branch of some) branch.base = '';
      const half = some.length >> 1;
      if (half) for (const part of [some.slice(0, half), some.slice(half)]) await lookAt(part);
    });
  await lookAt(beside.filter(({ tip }) => !looked.has(main + tip)));
  looked = new Map(beside.map(({ tip, base, files }) => [main + tip, { base, files }]));
  return beside.filter(({ base }) => base);
}

/**
 * Fills in `base` and `files`. Left out are branches with a commit of `me`, and those that, in the files `main` changed too, do not merge with it or
 * are on it in part: they may have landed, as another version. git is asked about all at once (#344): on Windows each process takes a tenth of a second.
 */
async function look(root: string, main: string, branches: PushedBranch[], me: string): Promise<void> {
  // Before 2.38 git cannot say whether two branches merge, and below it is asked only where they share a file.
  if (!branches.length || !(version ??= await gitVersion(root)) || version[0] < 2 || (version[0] === 2 && version[1] < 38)) return;
  const ask = async (args: string[], lines: string[]): Promise<string> => {
    const { code, stdout, stderr } = await gitResult(root, args, { input: lines.map((line) => `${line}\n`).join('') });
    if (code) throw new Error(`git ${args[0]}: ${stderr}`);
    return stdout;
  };
  // The commits that `main` does not have: a parent that is not among them is where a branch left it.
  const [commits, own] = [new Map<string, string[]>(), new Set<string>()];
  for (const line of (await ask(['rev-list', '--stdin', '--no-commit-header', '--format=%H%x00%P%x00%ae'], [...branches.map(({ tip }) => tip), `^${main}`])).split('\n')) {
    const [id = '', parents = '', email = ''] = line.split('\0');
    commits.set(id, parents.split(' ').filter(Boolean));
    if (!parents.includes(' ') && `<${email.toLowerCase()}>` === me) own.add(id);
  }
  for (const branch of branches) {
    const [its, bases] = [new Set([branch.tip]), new Set<string>()];
    for (const id of its) for (const parent of commits.get(id) ?? []) (commits.has(parent) ? its : bases).add(parent);
    if (![...its].some((id) => own.has(id))) branch.base = (bases.size > 1 ? await commonBase(root, main, branch.tip) : [...bases][0]) ?? '';
  }
  const left = branches.filter(({ base }) => base);
  // For each a line with a `/`, and the files it changed, then the same of `main` since each place where one left it. A name with a line end in it comes quoted, in one line.
  const bases = [...new Set(left.map(({ base }) => base))];
  const changed = (await ask(['diff-tree', '--stdin', '--always', '-r', '--name-only', '--no-renames', '--format=tformat:/'], [...left.map(({ tip, base }) => `${tip} ${base}`), ...bases.map((base) => `${main} ${base}`)])).split(/^\/$/m).slice(1).map((files) => files.split('\n').filter(Boolean));
  const onMain = new Map(bases.map((base, i) => [base, new Set(changed[left.length + i])]));
  for (const [i, branch] of left.entries()) {
    const { tip, base } = branch;
    const files = changed[i] ?? [];
    if (files.length > MAX_FILES) {
      branch.base = '';
      continue;
    }
    branch.files = files;
    const both = files.filter((path) => onMain.get(base)?.has(path));
    const texts = await filesAt(root, both.flatMap((path) => [base, tip, main].map((commit) => `${commit}:${path}`)));
    const landed = !texts || both.some((_, i) => landedScore(texts[3 * i] ?? null, texts[3 * i + 1] ?? GONE, texts[3 * i + 2] ?? null) > 0);
    if (landed || (both.length && (await mergeBranches(root, { parents: [main], files: new Map() }, { parents: [tip], files: new Map() }))?.conflicts.size !== 0)) branch.base = '';
  }
}

/** Where `mine`, the file `path` as it is here, conflicts with `branch` once `main` has it, and would not with `main` as it is. */
export async function pushedConflicts(root: string, path: string, mine: string, main: string, { tip, base }: PushedBranch): Promise<TrialConflict[]> {
  // This branch may have some of its commits, and `main` merged since: of two such commits git first merges one with the other.
  const start = (await gitResult(root, ['merge-base', '--all', 'HEAD', main, tip])).stdout.trim();
  const [driver, texts] = await Promise.all([mergeAttribute(root, path), start && !start.includes('\n') ? filesAt(root, [start, main, base, tip].map((commit) => `${commit}:${path}`)) : null]);
  // shortcut: a file that either side moved, added or deleted is left out, ask `mergeBranches` where it is if that is ever missed.
  if (!texts || texts.includes(null)) return [];
  const [from, onMain, before, theirs] = texts as [string, string, string, string];
  const next = onMain === before ? { conflicts: 0, merged: theirs } : await mergeFile(onMain, before, theirs);
  const { conflicts } = next.conflicts ? { conflicts: [] } : await trialMerge(mine, from, next.merged, driver);
  return conflicts.length && (await trialMerge(mine, from, onMain, driver)).conflicts.length ? [] : conflicts;
}
