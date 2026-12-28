// `coop restack` on the branch that others built on, once an earlier pull request of that branch is on main (#274): what
// its author wrote after it stays on his branch, or the restack stops, or it is said.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { landedAlone } from '../packages/daemon/src/stack.ts';
import { git, waitFor } from './helpers.mjs';
import { all, MAIN as PLAIN, swap, world } from './restack-keeps.mjs';

const MAIN = all(swap('m10()\n', 'm10()\n\n\n'), swap('m20()\n', 'm20()\n\n\n'))(PLAIN);
const FIRST = all(swap('m1()\n', 'm1()\nimport_logging()\n'), swap('m11()\n', 'remove(items) {\naudit(None)\nitems.remove()\nreturn_items()\n\n\nm11()\n'));
/** What the second commit does, one file each. */
const LATER = {
  'same-line': swap('audit(None)', 'audit(items)'),
  'other-line': swap('m21()', 'b21()'),
  function: swap('m21()\n', 'two(items) {\nstep(items)\nreturn_none()\n\n\nm21()\n'),
  beside: swap('return_items()\n', 'return_items()\n\n\ntwo(items) {\nstep(items)\nreturn_none()\n'),
  'takes-out': swap('audit(None)\n', ''),
  'takes-out-main': swap('m15()\n', ''),
  moves: all(swap('m15()\n', ''), swap('m12()\n', 'm12()\nm15()\n')),
  indents: swap('items.remove()\n', '  items.remove()\n'),
};
/** Somebody else's, far from the second commit and with a line equal to one of it. */
const THIRD = all(swap('m18()', 'third()'), swap('m4()\n', 'm4()\nreturn_none()\n'));
const HERS = swap('m6()', 'a6()');
const names = Object.keys(LATER);
const path = (name) => `src/own/${name}.ts`;

/** Two commits of `author`, both taken by `taker`, or only the first (`early`), who goes on; the first is on main by itself. */
async function start(t, { files = names, later = (name) => LATER[name], third = () => THIRD, review = () => all(), how = 'squashed', middle = false, early = false } = {}) {
  const w = await world(t);
  const [author, taker] = middle ? [w.alice, w.carol] : [w.bob, w.alice];
  const change = (dir, what) => {
    for (const name of files) {
      mkdirSync(dirname(join(dir, path(name))), { recursive: true });
      writeFileSync(join(dir, path(name)), what(name)(w.read({ clone: dir }, path(name))));
    }
  };
  const save = async (dir, message) => {
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', message);
  };
  const publish = async () => {
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const dev of [w.alice, w.bob, w.carol]) await git(dev.clone, 'fetch', '-q');
  };
  const take = async (dev, from) => {
    await from.who();
    await waitFor(async () => (await dev.who()).peers.some((peer) => peer.user === from.name && peer.lights.length >= files.length), { what: `${dev.name} to see the files` });
    await w.adopt(dev, '--all', '--from', from.name);
  };
  mkdirSync(join(w.seed, 'src/own'), { recursive: true });
  for (const name of files) writeFileSync(join(w.seed, path(name)), MAIN);
  await save(w.seed, 'files');
  await publish();
  for (const dev of [w.alice, w.bob, w.carol]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  const BELOW = middle ? swap('m8()', 'low8()') : all();
  if (middle) {
    change(w.bob.clone, () => BELOW);
    await save(w.bob.clone, 'below');
    await take(author, w.bob);
  }
  change(author.clone, () => FIRST);
  await save(author.clone, 'first');
  const first = (await git(author.clone, 'rev-parse', 'HEAD')).trim();
  if (early) await take(taker, author);
  change(author.clone, later);
  await save(author.clone, 'later');
  if (!early) await take(taker, author);
  change(taker.clone, () => HERS);
  await save(taker.clone, 'hers');
  let BEFORE = all();
  if (how === 'rebased') {
    // Main goes on in these files, and he merges it, before his first pull request is on it.
    BEFORE = swap('m23()', 'z23()');
    change(w.seed, () => BEFORE);
    await save(w.seed, 'before');
    await publish();
    await git(author.clone, 'merge', '-q', '--no-edit', 'origin/main');
  }
  await git(w.seed, 'fetch', '-q', author.clone, first);
  if (how === 'rebased') await git(w.seed, 'cherry-pick', first);
  else await git(w.seed, 'merge', '-q', '--squash', first);
  change(w.seed, review);
  if (how !== 'rebased') await save(w.seed, 'first (squashed)');
  change(w.seed, third);
  await save(w.seed, 'somebody');
  await publish();
  const onMain = (name) => all(BELOW, FIRST, BEFORE, review(name), third(name));
  const is = (dev, what) => {
    for (const name of files) assert.equal(w.read(dev, path(name)), what(name)(MAIN), `${dev.name}: ${name}`);
  };
  return { ...w, author, taker, onMain, is, save, publish };
}

for (const how of ['squashed', 'rebased']) {
  test(`his first commit is ${how}, and somebody changes the files: the second stays on his branch, and all of it merges in the end`, async (t) => {
    const w = await start(t, { how });
    const { bob, alice, onMain, is } = w;
    const result = await w.restack(bob);
    assert.deepEqual([result.status, result.undone, result.missing], ['done', [], []], result.error);
    is(bob, (name) => all(onMain(name), LATER[name]));
    // Alice's has what main has, until the rest comes.
    assert.equal((await w.restack(alice)).status, 'done');
    is(alice, (name) => all(onMain(name), HERS));
    await w.land(bob);
    await git(alice.clone, 'merge', '-q', '--no-edit', 'origin/main');
    is(alice, (name) => all(onMain(name), HERS, LATER[name]));
  });
}

test('alice restacks and is merged before his second commit: it stays on his branch', async (t) => {
  const w = await start(t);
  const { bob, alice, onMain, is } = w;
  assert.equal((await w.restack(alice)).status, 'done');
  await w.land(alice);
  const result = await w.restack(bob);
  assert.deepEqual([result.status, result.undone], ['done', []], result.error);
  is(bob, (name) => all(onMain(name), HERS, LATER[name]));
});

test('alice took his first commit only: what he does after it is his own, and nothing is said of it', async (t) => {
  const later = { ...LATER, common: swap('m21()\n', 'm21()\nreturn_none()\n'), 'takes-out-function': all(...['audit(None)\n', 'items.remove()\n', 'return_items()\n'].map((line) => swap(line, ''))) };
  // Somebody takes a line of the first out on main, where the second only moves one.
  const third = (name) => (name === 'moves' ? all(THIRD, swap('import_logging()\n', '')) : THIRD);
  const w = await start(t, { files: Object.keys(later), later: (name) => later[name], third, early: true });
  const { bob, onMain, is } = w;
  const result = await w.restack(bob);
  assert.deepEqual([result.status, result.undone, result.missing], ['done', [], []], result.error);
  is(bob, (name) => all(onMain(name), later[name]));
});

test("the same in the middle of a chain, where the first commit brought bob's work along", async (t) => {
  const w = await start(t, { middle: true });
  const { alice, onMain, is } = w;
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.undone, result.missing], ['done', [], []], result.error);
  is(alice, (name) => all(onMain(name), LATER[name]));
  assert.deepEqual(await w.stack(alice), {}, "bob's is on main");
});

test('somebody rewrites on main the line that his second commit rewrites: nothing is written, and it says what --landed would do', async (t) => {
  const w = await start(t, { files: ['other-line'], third: () => swap('m21()', 'third21()') });
  const { bob } = w;
  const before = w.read(bob, path('other-line'));
  const refused = await bob.coop('restack');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /other-line\.ts: 1 conflict\nNothing was changed\.\nOnly if alice's branch, built on yours, is on origin\/main too: coop restack --landed alice takes these places as they are there, without your lines\.\n.* commit, run the same command again, and then make your change again on the result\./);
  assert.equal(w.read(bob, path('other-line')), before);
});

test('his first commit was changed in review: what then leaves his branch, or comes back to it, is named', async (t) => {
  // Of 'reviewed' the reviewer rewrote the very line that he rewrites too (#480).
  const review = (name) => (name === 'reviewed' ? swap('audit(None)', 'audit(force)') : swap('items.remove()\n', 'items.remove()\nitems.check()\n'));
  const w = await start(t, { files: ['same-line', 'other-line', 'takes-out', 'reviewed'], later: (name) => LATER[name] ?? LATER['same-line'], review });
  const { bob } = w;
  const said = await bob.coop('restack');
  assert.equal(said.code, 0, said.stderr);
  for (const name of ['same-line', 'other-line', 'reviewed']) assert.match(said.stdout, new RegExp(`\\nsrc/own/${name}\\.ts: lines of yours are not in the merge\\. .* or an earlier pull request of yours, changed on its way\\. .* git diff HEAD\\^ -- src/own/${name}\\.ts, and put back what should stay`));
  assert.match(said.stdout, /\nsrc\/own\/takes-out\.ts: your branch had undone, .* If you had taken it out on purpose, take it out again and commit\./);
  assert.match(await git(bob.clone, 'diff', 'HEAD^', '--', path('other-line')), /^-b21\(\)/m, 'the command it names shows what left');
});

test('which version of a branch is on main by itself', async () => {
  const [one, two, three] = [FIRST, all(FIRST, LATER.function), all(FIRST, LATER.function, swap('m3()', 'b3()'))].map((how) => how(MAIN));
  const other = (text) => THIRD(text);
  const steps = (...texts) => texts.map((after, i) => ({ before: texts[i - 1] ?? MAIN, after }));
  const at = (...texts) => landedAlone(MAIN, [three, two, one], three, steps(...texts));
  assert.equal(await at(one, other(one)), one);
  assert.equal(await at(other(MAIN), other(one)), one, 'after a change of somebody else');
  assert.equal(await at(one, other(one), other(two)), two, 'two pull requests');
  assert.equal(await at(two, other(two)), two, 'one of both');
  assert.equal(await at(three, other(three)), null, 'all of it');
  assert.equal(await at(HERS(three)), null, 'a teammate built on it');
  assert.equal(await at(all(HERS, swap('b3()', 'm3()'))(three)), null, 'and took something out');
  assert.equal(await at(one, HERS(three), HERS(one)), null, 'and somebody took it out after that');
  assert.equal(await at(other(HERS(one)), HERS(one)), null, 'a teammate built on it and took the rest out; then a line of somebody else goes');
  assert.equal(await landedAlone(null, [two, one], two, [{ before: null, after: one }, { before: one, after: other(one) }]), one, 'a new file');
  const moved = LATER.moves(one);
  assert.equal(await landedAlone(MAIN, [moved, one], moved, steps(one, other(one))), one, 'a line moved since');
  assert.equal(await landedAlone(MAIN, [moved, one], moved, steps(one, other(HERS(moved)))), null, 'and a teammate has it moved too');
  // A line of it that the file had before too, and that somebody takes out there.
  const [again, gone] = [swap('m3()\n', 'm3()\nitems.remove()\n')(MAIN), swap('m3()\nitems.remove()\n', 'm3()\n')];
  const [first, both] = [FIRST(again), all(FIRST, LATER.function)(again)];
  assert.equal(await landedAlone(again, [both, first], both, [{ before: again, after: gone(again) }, { before: gone(again), after: gone(first) }]), first, 'after an equal line of the file is gone');
  // Right beside the import that it adds, a function that main got before it: merged once more, the two would conflict.
  const [file, imports, main] = ['use_a\n\nm1() {\nstep(1)\n}\n', swap('use_a\n', 'use_a\nuse_b\n'), swap('m1()', 't1() {\nstep(2)\n}\n\nm1()')];
  const next = all(imports, swap('step(1)', 'step(3)'))(file);
  assert.equal(await landedAlone(file, [next, imports(file)], next, [{ before: file, after: main(file) }, { before: main(file), after: all(imports, main)(file) }]), imports(file), 'beside a change of somebody else');
});
