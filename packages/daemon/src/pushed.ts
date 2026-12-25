/**
 * Branches that teammates pushed and that wait to be merged (#314), as this clone has them since its last fetch.
 * Nothing is fetched, and nothing goes over the relay. In doubt a branch is left out: what is told of one must be true.
 */
import { LIMITS, sanitizeUser, text } from '@coop/protocol';
import { commonBase, filesAt, gitResult, mergeAttribute } from './git.ts';
import { mergeBranches, mergeFile, trialMerge, type TrialConflict } from './merge.ts';
import { branchName, personName } from './policy.ts';
import { GONE, landedScore } from './stack.ts';

/** `name`: as the board would have it; `spec`: what a git command takes for it; `author`, `at`: of its last commit. */
export type PushedBranch = { name: string; spec: string; tip: string; author: string; at: number } & Looked;
/** Where a branch left main, and the files it changed. */
type Looked = { base: string; files: string[] };

const MAX_BRANCHES = 50;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;
/** By main's commit and the branch's: after a fetch most are as they were. */
const looked = new Map<string, Looked | null>();

/** The branches that wait beside `main`, a commit of the remote branch `mainRef`. `refs`: what `branchRefs` listed. */
export async function pushedBranches(root: string, mainRef: string, main: string, refs: string): Promise<PushedBranch[]> {
  const remote = /^refs\/remotes\/[^/]+\//.exec(mainRef)?.[0];
  // git would download what a partial clone left out.
  if (!remote || (await gitResult(root, ['config', '--get-regexp', '^remote\\..*\\.promisor$'])).stdout) return [];
  const me = (await gitResult(root, ['var', 'GIT_AUTHOR_IDENT'])).stdout.toLowerCase();
  const { stdout } = await gitResult(root, ['for-each-ref', '--sort=-committerdate', `--count=${MAX_BRANCHES}`, `--no-merged=${main}`, '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(authoremail)%00%(authorname)', remote]);
  if (looked.size > 10 * MAX_BRANCHES) looked.clear();
  const found: PushedBranch[] = [];
  for (const line of me ? stdout.split('\n').filter(Boolean) : []) {
    const [ref, tip, date, email, author] = line.split('\0') as [string, string, string, string, string];
    const [raw, at, key] = [ref.slice(remote.length), Number(date) * 1000, `${main} ${tip}`];
    if (at < Date.now() - MAX_AGE_MS || me.includes(email.toLowerCase()) || /^(HEAD|main|master|develop|dev)$/.test(raw) || `\n${refs}`.includes(`\nrefs/heads/${raw} `)) continue;
    if (!looked.has(key)) looked.set(key, await look(root, main, tip));
    const [known, name] = [looked.get(key), branchName(text(raw, LIMITS.maxBranchLength))];
    if (known) found.push({ name, spec: name === raw ? ref.slice('refs/remotes/'.length) : tip.slice(0, 12), tip, author: personName(sanitizeUser(author)), at, ...known });
  }
  // Of branches on top of each other the uppermost has it all.
  const tops = found.length > 1 ? (await gitResult(root, ['merge-base', '--independent', ...found.map(({ tip }) => tip)])).stdout : '';
  return found.filter(({ tip }) => !tops || tops.includes(tip));
}

/** Null for a branch that does not merge with `main`, or that is on it in part: it may have landed, as another version. */
async function look(root: string, main: string, tip: string): Promise<Looked | null> {
  const base = await commonBase(root, main, tip);
  if (!base) return null;
  const all = await mergeBranches(root, { parents: [main], files: new Map() }, { parents: [tip], files: new Map() });
  if (!all || all.conflicts.size) return null;
  const [files, onMain] = (await Promise.all([tip, main].map(async (to) => (await gitResult(root, ['diff', '--name-only', '--no-renames', '-z', base, to, '--'])).stdout.split('\0').filter(Boolean)))) as [string[], string[]];
  const both = files.filter((path) => onMain.includes(path));
  const texts = await filesAt(root, both.flatMap((path) => [base, tip, main].map((commit) => `${commit}:${path}`)));
  return !texts || both.some((_, i) => landedScore(texts[3 * i] ?? null, texts[3 * i + 1] ?? GONE, texts[3 * i + 2] ?? null) > 0) ? null : { base, files };
}

/** Where `mine`, the file `path` as it is here, conflicts with `branch` once `main` has it, and would not with `main` as it is. */
export async function pushedConflicts(root: string, path: string, mine: string, main: string, { tip, base }: PushedBranch): Promise<TrialConflict[]> {
  // This branch may have some of its commits.
  const start = (await gitResult(root, ['merge-base', 'HEAD', main, tip])).stdout.trim();
  const [driver, texts] = await Promise.all([mergeAttribute(root, path), start ? filesAt(root, [start, main, base, tip].map((commit) => `${commit}:${path}`)) : null]);
  // shortcut: a file that either side moved, added or deleted is left out, ask `mergeBranches` where it is if that is ever missed.
  if (!texts || texts.includes(null)) return [];
  const [from, onMain, before, theirs] = texts as [string, string, string, string];
  const next = onMain === before ? { conflicts: 0, merged: theirs } : await mergeFile(onMain, before, theirs);
  const { conflicts } = next.conflicts ? { conflicts: [] } : await trialMerge(mine, from, next.merged, driver);
  return conflicts.length && (await trialMerge(mine, from, onMain, driver)).conflicts.length ? [] : conflicts;
}
