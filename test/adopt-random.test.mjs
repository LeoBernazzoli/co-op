// Random short stories of three developers who adopt, undo, edit, commit, land and restack (#187): no line that is
// on main and that nobody took out on purpose is lost, none is doubled, and each developer's own lines stay.
// COOP_RANDOM_SEED repeats a run, COOP_RANDOM_MS makes it longer.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { git, run, waitFor } from './helpers.mjs';
import { setup } from './three.mjs';

// On CI a rerun of the same run plays the same stories: a loss does not turn green by trying again.
const CI_SEED = (Number(process.env.GITHUB_RUN_ID) + 1000 * parseInt(process.versions.node)) % 1_000_000;
const SEED = Number(process.env.COOP_RANDOM_SEED) || CI_SEED || Date.now() % 1_000_000;
const MS = Number(process.env.COOP_RANDOM_MS) || 5_000;

/** mulberry32 */
const random = (seed) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const linesOf = (text) => (text ?? '').split('\n').filter(Boolean);

test('random stories of adopting, undoing, landing and restacking lose and double no line', async (t) => {
  const w = await setup(t);
  const { seed } = w;
  const until = Date.now() + MS;
  const count = {};
  const seen = (what) => (count[what] = (count[what] ?? 0) + 1);
  for (let round = 0; round === 0 || Date.now() < until; round++) {
    seen('stories');
    const roundSeed = SEED + round;
    await story(w, seed, round, random(roundSeed), seen, `seed ${roundSeed}`);
  }
  t.diagnostic(`from seed ${SEED}: ${JSON.stringify(count)}`);
});

async function story(w, seed, round, rand, seen, name) {
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const often = (share) => rand() < share;
  const trail = [];
  const names = ['alice', 'bob', 'carol'].slice(0, often(0.5) ? 2 : 3);
  const files = [0, 1, 2].map((i) => `r${round}/f${i}.ts`);
  const news = Object.fromEntries(names.map((who) => [who, `r${round}/new-${who}.ts`]));
  const all = [...files, ...Object.values(news)];
  let made = 0;
  /** `head`: opens a function, with blank lines before it on disk. Between those git can have one addition twice (#263). */
  const line = (who, head = false) => `${who}_${round}_${++made}${head ? '_head' : ''}()`;
  const isHead = (one) => one.endsWith('_head()');
  /** What each developer took out or rewrote on purpose, by file; and what each wrote, and still has. */
  const meant = Object.fromEntries(names.map((who) => [who, new Map(all.map((path) => [path, new Set()]))]));

  /** Files each took as deleted: that deletion may have been merged away on main and still be waited for here. */
  const takenBack = new Set();
  /** Lines each was told are on main and not in the merge: said once. */
  const told = Object.fromEntries(names.map((who) => [who, new Set()]));
  const goneFor = Object.fromEntries(names.map((who) => [who, new Set()]));

  const put = (dir, path, lines) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), lines.map((one, i) => `${i && isHead(one) ? '\n\n' : ''}${one}\n`).join(''));
  };
  const has = (dir, path) => (existsSync(join(dir, path)) ? linesOf(readFileSync(join(dir, path), 'utf8')) : null);
  for (const path of files) put(seed, path, Array.from({ length: 12 }, (_, i) => line('main', i % 4 === 0)));
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-qm', `round ${round}`);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const base = (await git(seed, 'rev-parse', 'HEAD')).trim();
  const people = {};
  for (const who of names) {
    const clone = w.devs[who].clone;
    const g = (...args) => git(clone, ...args);
    people[who] = { who, dev: w.devs[who], clone, g, branch: `r${round}/${who}`, commits: 0 };
    await g('fetch', '-q');
    await g('checkout', '-q', '-f', '-B', `r${round}/${who}`, base);
    await g('branch', '-q', '-f', 'main', base).catch(() => {});
    await g('clean', '-qfd');
    await g('stash', 'clear');
    await w.devs[who].who();
  }
  const commit = async (p) => {
    await p.g('add', '-A');
    if ((await run('git', ['commit', '-qm', `${p.who} ${++p.commits}`], { cwd: p.clone })).code === 0) trail.push(`${p.who} commits`);
  };
  /** Rewrites, adds or removes a few lines, whoever wrote them; or makes one change, `only`. */
  const edit = (p, paths, only) => {
    for (const path of paths) {
      const lines = has(p.clone, path);
      if (!lines?.length) continue;
      if (!only && often(0.08)) {
        trail.push(`${p.who} deletes ${path}`);
        seen('deleted');
        for (const one of lines) meant[p.who].get(path).add(one);
        rmSync(join(p.clone, path));
        continue;
      }
      for (let n = only ? 1 : 1 + Math.floor(rand() * 2); n > 0 && lines.length; n--) {
        const how = only ?? pick(['rewrite', 'rewrite', 'add', 'remove', 'function']);
        const at = how === 'function' ? Math.max(0, lines.indexOf(pick(lines.filter(isHead)))) : Math.floor(rand() * lines.length);
        const adds = how === 'add' || how === 'function';
        if (!adds) meant[p.who].get(path).add(lines[at]);
        const fresh = Array.from({ length: { remove: 0, function: 4 }[how] ?? 1 }, (_, i) => line(p.who, how === 'function' && i === 0));
        lines.splice(at, adds ? 0 : 1, ...fresh);
        trail.push(`${p.who} ${adds ? `adds ${fresh.length} at` : `${how}s`} line ${at} of ${path}`);
      }
      put(p.clone, path, lines);
    }
  };
  const some = (list) => list.filter(() => often(0.5));
  /** In review, before the merge: takes out, rewrites or moves lines of their own, which others may have taken (#263). */
  const revise = (p) => {
    for (const path of all) {
      const lines = has(p.clone, path) ?? [];
      const own = lines.filter((one) => one.startsWith(`${p.who}_`));
      if (!own.length || often(0.3)) continue;
      const at = lines.indexOf(pick(own));
      const [one] = lines.splice(at, 1);
      const how = pick(['takes out', 'takes out', 'rewrites', 'moves']);
      if (how === 'moves') lines.splice(Math.floor(rand() * (lines.length + 1)), 0, one);
      else meant[p.who].get(path).add(one);
      if (how === 'rewrites') lines.splice(at, 0, line(p.who));
      put(p.clone, path, lines);
      trail.push(`${p.who} ${how} their own ${one} in ${path}`);
      seen(`${how} in review`);
    }
  };
  const adopt = async (p, from) => {
    const mine = (await from.dev.who()).own.map((light) => light.path).sort().join();
    await waitFor(async () => (await p.dev.who()).peers.some((one) => one.user === from.who && one.lights.map((light) => light.path).sort().join() === mine), { what: `${p.who} to see ${from.who}'s files (${name})` });
    const result = await p.dev.coop('adopt', '--all', '--from', from.who);
    trail.push(`${p.who} adopts from ${from.who}${result.code ? ` (refused: ${result.stderr.trim().slice(0, 100)})` : ''}`);
    seen(result.code ? 'adopt refused' : 'adopt');
    if (!result.code) for (const path of Object.values(await w.stack(p.dev)).flat()) if (!has(p.clone, path)) goneFor[p.who].add(path);
    return result.code === 0;
  };
  /** Git takes back what was taken: `before` is what the files were, with what had been changed in them on purpose. */
  const undo = async (p) => {
    const how = pick(['reset', 'stash', 'popped', 'checkout', 'files', 'part', 'revert', 'recreate']);
    trail.push(`${p.who} undoes it: ${how}`);
    seen(how);
    const forget = (paths) => paths.forEach((path) => meant[p.who].get(path).clear());
    if (how === 'reset') {
      await p.g('add', '-A');
      await p.g('reset', '-q', '--hard', base);
      forget(all);
    } else if (how === 'stash' || how === 'popped') {
      await p.g('stash', 'push', '-q', '-u');
      const stashed = (await p.g('stash', 'list')).trim() !== '';
      await p.dev.who();
      if (stashed && how === 'popped') await p.g('stash', 'pop', '-q');
      else if (stashed) forget(all);
    } else if (how === 'checkout' || how === 'files') {
      if (often(0.5)) await commit(p);
      const paths = how === 'files' ? some(files) : files;
      if (paths.length) await p.g('checkout', '-q', base, '--', ...paths);
      forget(paths);
    } else if (how === 'part') {
      // As `git checkout -p` does: one place of the difference goes back.
      const path = pick(files);
      const diff = await p.g('diff', '-U0', base, '--', path);
      const hunks = diff.split(/^(?=@@ )/m);
      if (hunks.length > 1) {
        const hunk = pick(hunks.slice(1));
        const undone = await run('git', ['apply', '-R', '--unidiff-zero', '-'], { cwd: p.clone, input: hunks[0] + hunk });
        assert.equal(undone.code, 0, undone.stderr);
        for (const back of hunk.split('\n').filter((one) => one[0] === '-')) meant[p.who].get(path).delete(back.slice(1));
        // Once merged, that is what became of the line, for who wrote it too.
        for (const gone of hunk.split('\n').filter((one) => one[0] === '+')) takenBack.add(gone.slice(1));
        if (!(await p.g('diff', base, '--', path))) forget([path]);
      }
    } else if (how === 'revert') {
      await commit(p);
      if ((await p.g('rev-list', '--count', `${base}..HEAD`)).trim() !== '0') {
        await p.g('revert', '--no-edit', 'HEAD');
        // Of an earlier commit something may be left.
        for (const path of all) for (const one of has(p.clone, path) ?? []) meant[p.who].get(path).delete(one);
        if ((await p.g('rev-list', '--count', `${base}..HEAD`)).trim() === '2') forget(all);
      }
    } else {
      await commit(p);
      await p.g('checkout', '-q', '--detach');
      await p.g('branch', '-qD', p.branch);
      await p.g('checkout', '-q', '-b', p.branch, base);
      forget(all);
    }
    if (often(0.5)) await p.dev.who();
  };
  // The command leaves out the blank lines at its end, which are those of the file it prints last.
  const diff = async (p) => new Map((await p.dev.coop('diff')).stdout.split(/^(?=diff --git )/m).map((part) => [part.match(/^diff --git a\/(\S+)/)?.[1], part.trimEnd()]));
  /** Takes a newer version on top of what is committed, and git goes back to the commit. */
  const again = async (p, from) => {
    await commit(p);
    edit(from, some(files));
    const before = [...meant[p.who]].map(([path, lines]) => [path, new Set(lines)]);
    const at = new Map(all.map((path) => [path, String(has(p.clone, path))]));
    const own = await diff(p);
    if (!(await adopt(p, from))) return;
    // Where nothing was written, nothing shows that it was undone; and a new file that is gone counts as deleted while the rest stands.
    const written = all.filter((path) => at.get(path) !== 'null' && String(has(p.clone, path)) !== at.get(path));
    trail.push(`${p.who} goes back to the last commit`);
    seen('second undone');
    await p.g('add', '-A');
    await p.g('reset', '-q', '--hard');
    meant[p.who] = new Map(before);
    // The branch is as it was, and so is what counts as its own.
    const now = await diff(p);
    for (const path of written) assert.equal(now.get(path), own.get(path), `${path}: ${name}\n${trail.join('\n')}`);
  };
  /** A sparse checkout hides a file for a while, in which newer versions are taken. */
  const hide = async (p, from) => {
    await commit(p);
    edit(from, some(files));
    const path = pick(files);
    trail.push(`${p.who} hides ${path} for a while`);
    seen('hidden');
    const takenFrom = async () => Object.entries(await w.stack(p.dev)).find(([, paths]) => paths.includes(path))?.[0];
    const before = await takenFrom();
    // What its developer deleted is not hidden by it.
    const had = has(p.clone, path) !== null;
    await p.g('sparse-checkout', 'set', '--no-cone', '/*', `!/${path}`);
    const there = had && has(p.clone, path) === null;
    await adopt(p, from);
    if (there) assert.equal(await takenFrom(), before, `${path} while it is hidden: ${name}\n${trail.join('\n')}`);
    await p.g('sparse-checkout', 'disable');
  };
  /** Merges main and gives it up: before the merge is committed, or after. */
  const giveUp = async (p, from) => {
    await commit(p);
    await p.g('fetch', '-q');
    const head = (await p.g('rev-parse', 'HEAD')).trim();
    const early = often(0.5);
    trail.push(`${p.who} merges main and gives it up, ${early ? 'before' : 'after'} the commit`);
    seen('merge given up');
    const { code } = await run('git', ['merge', '-q', '--no-ff', early ? '--no-commit' : '--no-edit', 'origin/main'], { cwd: p.clone });
    await p.dev.who();
    // Refused while the merge is open.
    if (!code && from) await adopt(p, from);
    await p.g('add', '-A');
    await p.g('reset', '-q', '--hard', head);
    if (often(0.5)) await p.dev.who();
  };
  const land = async (p, commitish = 'HEAD') => {
    await commit(p);
    await p.g('push', '-q', '-f', 'origin', `${commitish}:refs/heads/${p.branch}`);
    await git(seed, 'fetch', '-q', 'origin');
    let how = pick(['merge', 'squash', 'rebase']);
    if (how === 'rebase' && (await git(seed, 'rev-list', '--merges', `HEAD..origin/${p.branch}`)).trim()) how = 'squash';
    trail.push(`${p.who} lands ${commitish} (${how})`);
    seen(how);
    const commits = (await git(seed, 'rev-list', '--reverse', `HEAD..origin/${p.branch}`)).trim().split('\n').filter(Boolean);
    if (!commits.length) return true;
    const onMain = all.map((path) => has(seed, path) ?? []);
    const args = { merge: ['merge', '-q', '--no-ff', '--no-edit', `origin/${p.branch}`], squash: ['merge', '-q', '--squash', `origin/${p.branch}`], rebase: ['cherry-pick', '--allow-empty', '--keep-redundant-commits', ...commits] }[how];
    if ((await run('git', args, { cwd: seed })).code !== 0) {
      await git(seed, 'reset', '-q', '--hard');
      return false;
    }
    if (how === 'squash') await run('git', ['commit', '-qm', `${p.who} (squashed)`], { cwd: seed });
    // Commit by commit, one that adopts and one that undoes it take lines out of a main that had them already: git's doing, whoever restacks next.
    if (how === 'rebase') for (const [i, path] of all.entries()) for (const one of onMain[i]) if (!(has(seed, path) ?? []).includes(one)) takenBack.add(one);
    await git(seed, 'push', '-q', 'origin', 'HEAD:main');
    return true;
  };
  const restack = async (p) => {
    await commit(p);
    await p.g('fetch', '-q');
    const before = new Map(all.map((path) => [path, has(p.clone, path)]));
    const onMain = new Map(all.map((path) => [path, has(seed, path)]));
    const result = JSON.parse((await p.dev.coop('restack', '--json')).stdout);
    trail.push(`${p.who} restacks: ${result.status}`);
    // Said once: after that the file is just not there.
    for (const path of result.carried) goneFor[p.who].add(path);
    seen(`restack ${result.status}`);
    if (result.joined.length) seen('joined');
    const where = `${name}\n${trail.join('\n')}\n${JSON.stringify(result)}`;
    if (result.status !== 'done') {
      assert.ok(['waiting', 'nothing', 'conflicts'].includes(result.status) || /already contains/.test(result.error), where);
      if (result.status === 'conflicts') return false;
      // It says that a plain merge does it.
      return (await run('git', ['merge', '-q', '--no-edit', 'origin/main'], { cwd: p.clone })).code === 0 || (await p.g('merge', '--abort'), false);
    }
    for (const path of all) {
      const now = has(p.clone, path);
      const notes = result.undone.filter((file) => file.path === path);
      for (const note of notes) seen(note.kept ? 'said kept' : 'said lost');
      const lines = now ?? [];
      const dump = `${where}\nmain:\n${(onMain.get(path) ?? ['(none)']).join('\n')}\nbefore:\n${(before.get(path) ?? ['(none)']).join('\n')}\nafter:\n${lines.join('\n')}`;
      const mainDeleted = files.includes(path) && !onMain.get(path);
      assert.ok(now || !before.get(path) || mainDeleted, `${path} left the branch: ${dump}`);
      const deleted = now === null && (result.carried.includes(path) || (!before.get(path) && goneFor[p.who].has(path)));
      const times = (list, one) => list.filter((other) => other === one).length;
      // Of a file that waits, a line alone whose copy is not right beside it is not seen: a limit that the guide names.
      const doubled = lines.map((one) => (times(lines, one) > Math.max(1, times(onMain.get(path) ?? [], one)) ? 'x' : ' ')).join('');
      const alone = !/xx/.test(doubled) && result.files.some((file) => file.path === path && !file.landed);
      if (alone && doubled.includes('x')) seen('alone and twice');
      assert.ok(alone || !doubled.includes('x'), `doubled in ${path}: ${dump}`);
      // Took out the very line that a teammate had rewritten, after undoing that: the file looks as if theirs was taken out.
      const both = [...meant[p.who].get(path)].some((one) => one.startsWith('main_') && !(onMain.get(path) ?? []).includes(one));
      // Or went on by hand right beside the place that was undone, or in it: a line of their own there looks like that one rewritten.
      const inPlace = (next, by, mine = before.get(path) ?? []) => mine.includes(next) && mine[mine.indexOf(next) - by]?.startsWith(`${p.who}_`);
      const beside = (one, main = onMain.get(path)) => takenBack.has(one) && [-1, 1].some((by) => meant[p.who].get(path).has(main[main.indexOf(one) + by]) || inPlace(main[main.indexOf(one) + by], by));
      // Whose version this branch has: they may have built on somebody else's, and rewritten a line of it.
      const built = result.files.find((file) => file.path === path && file.role === 'taken')?.user;
      for (const one of onMain.get(path) ?? []) {
        // Of a line that was always on main, or that they rewrote, and that this branch does not have, a teammate's version of the file took it out.
        if (!(before.get(path) ?? []).includes(one) && (one.startsWith('main_') || (built && !one.startsWith(`${built}_`) && meant[built].get(path).has(one)))) continue;
        if (!lines.includes(one) && !meant[p.who].get(path).has(one) && !deleted && !both && !beside(one) && !told[p.who].has(one)) assert.ok(notes.some((note) => !note.kept) && told[p.who].add(one), `lost in silence, ${one} in ${path}: ${dump}`);
      }
      // Named, or said to wait, which says as much of a file that is there in the smaller part.
      const said = notes.length || mainDeleted || result.files.some((file) => file.path === path && !file.landed) || result.missing.some((file) => file.path === path);
      if (result.missing.some((file) => file.path === path)) seen('said not to be all there');
      // What its author took out after it was given is here still: that is said, or that the file waits.
      for (const one of lines) {
        if (names.some((who) => who !== p.who && meant[who].get(path).has(one)) && !(onMain.get(path) ?? []).includes(one) && !one.startsWith('main_') && !one.startsWith(`${p.who}_`)) assert.ok(said, `back in silence, ${one} in ${path}: ${dump}`);
        // And what this branch took out itself does not come back with main, in a file it took: elsewhere the merge is git's own, and who took hers may have put it back.
        if (result.files.some((file) => file.path === path && file.role === 'taken') && meant[p.who].get(path).has(one) && before.get(path) && !before.get(path).includes(one)) assert.ok(notes.some((note) => note.kept), `taken out here and back in silence, ${one} in ${path}: ${dump}`);
      }
      for (const one of before.get(path) ?? []) {
        // A teammate's line that is not on main yet, and that nobody took out. In a file it shares no more, main had it, and somebody took it out there.
        if (result.files.some((file) => file.path === path) && !/^main_/.test(one) && !one.startsWith(`${p.who}_`) && !lines.includes(one) && now !== null && !takenBack.has(one)) assert.ok(said || names.some((who) => meant[who].get(path).has(one)), `not on main yet and lost in silence, ${one} in ${path}: ${dump}`);
        if (one.startsWith(`${p.who}_`)) assert.ok(lines.includes(one) || (now === null && mainDeleted) || takenBack.has(one) || names.some((who) => meant[who].get(path).has(one)), `${p.who}'s own ${one} is gone from ${path}: ${dump}`);
      }
    }
    return true;
  };

  const [alice, bob, carol] = names.map((who) => people[who]);
  // Few changes, where git sees no conflict: a function, one change on top of it, and something else in review (#263).
  if (often(0.3)) {
    seen('changed in review only');
    for (const how of ['function', 'add']) edit(alice, files, how);
    if (!(await adopt(bob, alice))) return;
    for (const path of files) edit(bob, [path], pick(['rewrite', 'rewrite', 'remove']));
    revise(alice);
    if (!(await land(alice))) return seen('did not land');
    if (!(await restack(bob))) seen('ends in a conflict');
    return;
  }
  edit(alice, [pick(files), ...some(files)]);
  /** A file that main does not have; those who build on it may be given it. */
  const create = (p) => {
    if (has(p.clone, news[p.who])) return;
    put(p.clone, news[p.who], [1, 2, 3].map(() => line(p.who)));
    trail.push(`${p.who} creates ${news[p.who]}`);
  };
  if (often(0.5)) create(alice);
  if (often(0.5)) await commit(alice);
  if (often(0.3)) edit(bob, some(files));
  /** One developer builds on another: takes, changes, and in most stories undoes some of it and goes on. */
  const build = async (p, from) => {
    const elsewhere = often(0.25);
    if (elsewhere) await p.g('checkout', '-q', '-b', `${p.branch}-first`);
    if (!(await adopt(p, from))) return;
    if (elsewhere) {
      trail.push(`${p.who} gives the branch another name`);
      await p.g('branch', '-qD', p.branch);
      await p.g(...(often(0.5) ? ['branch', '-m'] : ['checkout', '-q', '-b']), p.branch);
      await p.dev.who();
    }
    if (often(0.5)) edit(p, some(all));
    if (often(0.3)) create(p);
    if (often(0.5)) await commit(p);
    if (often(0.7)) await undo(p);
    if (often(0.5)) edit(p, some(all));
    if (often(0.2)) await adopt(p, from);
    if (often(0.3)) await again(p, from);
    if (often(0.2)) await hide(p, from);
    if (often(0.2)) create(p);
  };
  await build(bob, alice);
  if (carol) await build(carol, pick([alice, bob]));
  if (often(0.3)) edit(alice, some(files));
  for (const p of Object.values(people)) if (often(0.6)) revise(p);

  // An earlier pull request of alice's branch: her last commit comes later.
  if (often(0.3)) {
    await commit(alice);
    if (Number(await alice.g('rev-list', '--count', `${base}..HEAD`)) > 1) {
      seen('in two pull requests');
      if (!(await land(alice, 'HEAD~1'))) return seen('did not land');
      // With what somebody else changed after it, main has more than that pull request (#274).
      if (often(0.7)) {
        for (const path of files) {
          const lines = has(seed, path);
          if (lines) put(seed, path, lines.toSpliced(Math.floor(rand() * lines.length), 0, line('main')));
        }
        await git(seed, 'commit', '-qam', 'somebody');
        await git(seed, 'push', '-q', 'origin', 'HEAD:main');
        trail.push('somebody adds a line to each file on main');
        seen('something else after the first');
      }
      for (const p of [bob, alice]) if (!(await restack(p))) return seen('ends in a conflict');
    }
  }

  // Somebody else lands the very change that alice made to one file: hers is on main before her branch is.
  const same = files.find((path) => has(alice.clone, path) && has(alice.clone, path).join() !== has(seed, path)?.join());
  if (same && often(0.3)) {
    put(seed, same, has(alice.clone, same));
    await git(seed, 'commit', '-qam', 'the same change');
    await git(seed, 'push', '-q', 'origin', 'HEAD:main');
    trail.push(`somebody lands the same change to ${same}`);
    seen('the same change');
    if (!(await restack(pick(Object.values(people))))) return seen('ends in a conflict');
  }

  // Mostly in the order they were built, each restacked on what landed before.
  const order = often(0.2) ? [...names].reverse() : names;
  for (const [i, who] of order.entries()) {
    if (i && often(0.3)) await giveUp(people[who], people[order[i + 1]]);
    if (i && !(await restack(people[who]))) return seen('ends in a conflict');
    if (i < order.length - 1 && !(await land(people[who]))) return seen('did not land');
  }
}
