// `coop restack` when a teammate's branch changed between `coop adopt` and his merge (#263): nothing comes twice, no change of
// this branch is lost, and nothing of his goes or comes back without a word.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { A, all, LATER, MAIN as PLAIN, R, swap, world } from './restack-keeps.mjs';
import { HELP } from './three.mjs';

// Blank lines around the functions, as in a program: there git takes two additions of one function for two places, and has it twice.
const MAIN = all(swap('m10()\n', 'm10()\n\n\n'), swap('m20()\n', 'm20()\n\n\n'))(PLAIN);
const FN = 'remove(items) {\naudit(None)\nitems.remove()\nreturn_items()\n';
/** Bob's import, far from his function. */
const THEIRS = all(swap('m1()\n', 'm1()\nimport_logging()\n'), swap('m11()\n', `${FN}\n\nm11()\n`));
const WITHOUT = swap('import_logging()\n', '');
const ABOVE = swap('m10()', 'm10(200)');
const THIRD = swap('m18()', 'third()');
const OTHER = all(swap('m4()\n', 'm4()\nthird1()\nthird2()\nthird3()\nthird4()\n'), swap('m11()\n', ''));
const MORE = swap('m21()\n', 'm21()\nlater(1)\nlater(2)\n');
/** Most of his work, so that what is on main without it is the smaller part. */
const MOST = swap('m21()\n', `m21()\n${Array.from({ length: 6 }, (_, i) => `later(${i})\n`).join('')}`);
const MISSING = [{ path: A, user: 'bob' }];

async function onMain(w, file, how) {
  writeFileSync(join(w.seed, file), how(await w.onMain(file)));
  await git(w.seed, 'commit', '-qam', 'somebody');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [w.alice, w.bob, w.carol]) await git(dev.clone, 'fetch', '-q');
}

async function start(t) {
  const w = await world(t);
  await onMain(w, A, () => MAIN);
  for (const dev of [w.alice, w.bob, w.carol]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  return w;
}

/** Bob writes, alice takes it and goes on, bob changes his mind and is merged. */
async function story(t, hers, his) {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, THEIRS);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, hers);
  await w.commit(alice);
  await w.change(bob, A, his);
  await w.commit(bob);
  await w.land(bob);
  return w;
}

for (const [what, hers, undone = []] of [
  ['right above his function', ABOVE],
  ['far from it', LATER],
  ['in his lines, one of which she took out', all(ABOVE, swap('audit(None)\n', '')), [{ path: A, user: 'bob', kept: false }]],
]) {
  test(`he took a line out before his merge, and she changed the file ${what}: main and her change, and nothing left to do`, async (t) => {
    const w = await story(t, hers, WITHOUT);
    const result = await w.restack(w.alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(w.read(w.alice, A), all(THEIRS, WITHOUT, hers)(MAIN));
    assert.deepEqual(result.missing, MISSING);
    // And what she took out of his lines: main has it, her branch does not.
    assert.deepEqual(result.undone, undone);
    assert.deepEqual(await w.stack(w.alice), {});
  });
}

test('the same with a third change to the file on main, and what the command says', async (t) => {
  const w = await story(t, ABOVE, WITHOUT);
  await onMain(w, A, THIRD);
  const said = await w.alice.coop('restack');
  assert.equal(said.code, 0, said.stderr);
  assert.equal(w.read(w.alice, A), all(THEIRS, WITHOUT, ABOVE, THIRD)(MAIN));
  assert.match(said.stdout, /\n {2}src\/adds\.ts {2}taken from bob: on origin\/main, but not all of it\n/);
  assert.match(said.stdout, /\norigin\/main does not have all that you took from bob: git diff HEAD\^ -- src\/adds\.ts shows what left\. .* comes with that merge\. .* before then, bob merges origin\/main into their branch first, and takes out what git puts in twice there; after that: coop adopt <files> --from bob\.\n/);
  assert.doesNotMatch(said.stdout, /by hand|only what is there/);
  assert.match(await git(w.alice.clone, 'diff', 'HEAD^', '--', A), /^-import_logging/m, 'the command it names shows what left');
});

test('all of his work is on main, where somebody took out an old line equal to one of his, and put one in equal to one that he took out: nothing is missing', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const OLD = swap('m18()\n', 'm18()\naudit(None)\n');
  await onMain(w, A, OLD);
  for (const dev of [alice, bob]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  const HIS = all(THEIRS, swap('m14()\n', ''));
  await w.change(bob, A, HIS);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, ABOVE);
  await w.commit(alice);
  await onMain(w, A, all(swap('m18()\naudit(None)\n', 'm18()\n'), swap('m22()\n', 'm22()\nm14()\n')));
  await w.land(bob);
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.missing, result.undone], ['done', [], []], result.error);
  assert.equal(w.read(alice, A), all(HIS, ABOVE, swap('m22()\n', 'm22()\nm14()\n'))(MAIN));
});

test('more files than an agent reads one by one: one sentence for the teammate, cut as other lists are', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const files = Array.from({ length: 22 }, (_, i) => `src/many/f${i + 10}.ts`);
  const write = (dir, how) => files.forEach((file) => writeFileSync(join(dir, file), how(MAIN)));
  for (const dir of [w.seed, alice.clone, bob.clone]) mkdirSync(join(dir, 'src/many'));
  write(w.seed, all());
  await git(w.seed, 'add', '-A');
  await onMain(w, A, LATER);
  for (const dev of [alice, bob]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  write(bob.clone, THEIRS);
  await bob.who();
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === 'bob' && peer.lights.length === files.length), { what: 'alice to see all of them' });
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.commit(alice);
  write(bob.clone, all(THEIRS, WITHOUT));
  await w.commit(bob);
  await w.land(bob);
  const said = await alice.coop('restack');
  assert.equal(said.code, 0, said.stderr);
  assert.equal(said.stdout.match(/, but not all of it\n/g)?.length, 22, said.stdout);
  assert.equal(said.stdout.match(/does not have all that you took/g).length, 1, said.stdout);
  assert.match(said.stdout, / src\/many\/f28\.ts src\/many\/f29\.ts \(and 2 more, see above\) shows what left/);
});

for (const [what, line, hers, his] of [
  ['the import', 'import_logging()', WITHOUT, all(WITHOUT, swap('m16()\n', 'm16()\nimport_logging()\n'))],
  ['a line of his function', 'items.remove()', swap('items.remove()\n', ''), all(swap('items.remove()\n', ''), swap('m16()\n', 'm16()\nitems.remove()\n'))],
]) {
  test(`she took out ${what}, and he moved it before his merge: git puts it back, and that is said`, async (t) => {
    const w = await story(t, all(hers, LATER), his);
    const result = await w.restack(w.alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(w.read(w.alice, A).split(line).length, 2);
    assert.deepEqual([result.undone, result.missing], [[{ path: A, user: 'bob', kept: true }], []]);
  });
}

test('his work comes in two pull requests: after the first the rest is named, coop adopt brings it back, and it merges with the second', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const TWO = swap('m21()\n', 'two(items) {\nstep(items)\nend(items)\n\n\nm21()\n');
  await w.change(bob, A, THEIRS);
  await w.commit(bob);
  await w.change(bob, A, TWO);
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  // Right above each of his functions: put back by hand, the second would be there twice in the end.
  const HERS = all(ABOVE, swap('m20()', 'm20(200)'));
  await w.change(alice, A, HERS);
  await w.commit(alice);
  await onMain(w, A, THEIRS);
  const first = await w.restack(alice);
  assert.deepEqual([first.status, first.missing], ['done', MISSING], first.error);
  assert.equal(w.read(alice, A), all(THEIRS, HERS)(MAIN));
  await w.adopt(alice, A, '--from', 'bob');
  const hers = all(THEIRS, TWO, HERS)(MAIN);
  assert.equal(w.read(alice, A), hers);
  await w.commit(alice);
  // Of his own branch nothing goes.
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, A), all(THEIRS, TWO)(MAIN));
  await w.land(bob);
  const second = await w.restack(alice);
  assert.deepEqual([second.status, second.missing, second.undone], ['done', [], []], second.error);
  await git(alice.clone, 'merge', '-q', 'origin/main');
  assert.equal(w.read(alice, A), hers);
  assert.deepEqual(await w.stack(alice), {});
});

test('she changed a line of his that is not on main: nothing is written, and once the rest is there it merges', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, all(THEIRS, MORE));
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, swap('later(1)', 'later(alice)'));
  await w.commit(alice);
  await onMain(w, A, THEIRS);
  const hers = w.read(alice, A);
  const refused = await alice.coop('restack');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /\norigin\/main does not have all that you took from bob in src\/adds\.ts\. If the rest is still to come, wait for it/);
  assert.equal(w.read(alice, A), hers);
  await onMain(w, A, MORE);
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.missing], ['done', []], JSON.stringify(result));
  assert.equal(w.read(alice, A), hers);
});

test('less than most of it is on main, where git would have his function twice: nothing is written, and it says how to go on', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, all(THEIRS, MOST));
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, ABOVE);
  await w.commit(alice);
  // Somebody else's function in the same file hides nothing, nor does a line taken out right beside his.
  await onMain(w, A, all(THEIRS, THIRD, OTHER));
  await onMain(w, R, LATER);
  const refused = await alice.coop('restack');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /^(coop: )?git would put lines that this branch and origin\/main both have there twice, without a conflict: src\/adds\.ts\.\n[^]*Nothing was changed\.\n.*coop restack --landed bob\.\norigin\/main .* in src\/adds\.ts\. If the rest is still to come, wait for it.*\n$/);
  assert.doesNotMatch(refused.stderr, /\d conflict|need the same lines/);
  // It says so because it is so.
  const plain = (await git(alice.clone, 'merge-tree', '--write-tree', 'HEAD', 'origin/main')).trim();
  assert.equal((await git(alice.clone, 'show', `${plain}:${A}`)).split('items.remove()').length, 3);
  assert.equal(w.read(alice, A), all(THEIRS, MOST, ABOVE)(MAIN));
  const result = await w.restack(alice, '--landed', 'bob');
  assert.deepEqual([result.status, result.missing], ['done', MISSING], JSON.stringify(result));
  assert.equal(w.read(alice, A), all(THEIRS, THIRD, OTHER, ABOVE)(MAIN));
});

test("the same through alice, of whose own work main has nothing, in two files: both are named", async (t) => {
  const w = await start(t);
  const { alice, bob, carol } = w;
  await onMain(w, R, () => MAIN);
  for (const dev of [alice, bob, carol]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  const both = async (dev, how) => {
    for (const file of [A, R]) await w.change(dev, file, how);
    await w.commit(dev);
  };
  await w.write(bob, HELP, 'export const help = 2\n');
  await both(bob, all(THEIRS, MOST));
  await w.adopt(alice, '--all', '--from', 'bob');
  await both(alice, swap('m23()', 'a23()'));
  await w.adopt(carol, '--all', '--from', 'alice');
  await w.adopt(carol, HELP, '--from', 'bob');
  await both(carol, ABOVE);
  for (const file of [A, R]) await onMain(w, file, THEIRS);
  await onMain(w, HELP, () => 'export const help = 2\n');
  const result = await w.restack(carol);
  assert.deepEqual([result.status, result.conflicts], ['conflicts', [A, R].map((path) => ({ path, count: 0 }))], JSON.stringify(result));
  assert.deepEqual(result.missing, [A, R].map((path) => ({ path, user: 'alice' })));
});

test("while his file waits, somebody else's check of the same few lines is no copy of his, and a line of his that comes back is named", async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, all(THEIRS, MOST));
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, WITHOUT);
  await w.commit(alice);
  const CHECKS = all(swap('m4()\n', 'done = m4()\naudit(None)\nitems.remove()\n'), swap('m15()\n', 'm15()\naudit(None)\nitems.remove()\n'));
  // Of his work main has the import, which alice had taken out.
  await onMain(w, A, all(swap('m1()\n', 'm1()\nimport_logging()\n'), CHECKS));
  await onMain(w, R, LATER);
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.missing, result.undone], ['done', [], [{ path: A, user: 'bob', kept: true }]], result.error);
  assert.equal(w.read(alice, A), all(THEIRS, MOST, CHECKS)(MAIN));
  assert.deepEqual(await w.stack(alice), { bob: [A] });
});

test('while his file waits, somebody else adds a common line that she had rewritten in old code: nothing of his is said to come back', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const NONE = 'return_none()\n';
  const COMMON = swap('m18()\n', `m18()\n${NONE}`);
  await onMain(w, A, COMMON);
  for (const dev of [alice, bob]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  const HIS = swap('m11()\n', `${FN}${NONE}\n\nm11()\n`);
  await w.change(bob, A, HIS);
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  const HERS = swap(`m18()\n${NONE}`, 'm18()\nreturn_empty()\n');
  await w.change(alice, A, HERS);
  await w.commit(alice);
  const ANY = swap('m4()\n', `m4()\nthird()\n${NONE}`);
  await onMain(w, A, ANY);
  await onMain(w, R, LATER);
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.missing, result.undone], ['done', [], []], result.error);
  assert.equal(w.read(alice, A), all(COMMON, HIS, HERS, ANY)(MAIN));
  assert.deepEqual(await w.stack(alice), { bob: [A] });
});

test('half of what she took is on main, and she had taken out the line above it: nothing comes twice', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, all(swap('m10()\n', 'm10()\nhis(1)\n'), swap('m20()\n', 'm20()\nhis(2)\n')));
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, swap('m10()\n', ''));
  await w.commit(alice);
  await w.change(bob, A, swap('his(2)\n', ''));
  await w.commit(bob);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'conflicts');
  const result = await w.restack(alice, '--landed', 'bob');
  assert.deepEqual([result.status, result.missing], ['done', MISSING], JSON.stringify(result));
  assert.equal(w.read(alice, A), all(swap('m10()\n', 'his(1)\n'))(MAIN));
});

test("a line of bob's taken through alice, that he took out before his merge, while alice's branch waits", async (t) => {
  const w = await start(t);
  const { alice, bob, carol } = w;
  await w.change(bob, A, THEIRS);
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, swap('m20()\n', 'a20()\na21()\na22()\na23()\na24()\na25()\n'));
  await w.commit(alice);
  await w.adopt(carol, '--all', '--from', 'alice');
  await w.adopt(carol, R, '--from', 'bob');
  await w.change(carol, A, ABOVE);
  await w.commit(carol);
  await w.change(bob, A, WITHOUT);
  await w.commit(bob);
  await w.land(bob);
  const before = w.read(carol, A);
  const result = await w.restack(carol);
  assert.deepEqual([result.status, result.missing], ['done', [{ path: A, user: 'alice' }]], JSON.stringify(result));
  assert.equal(w.read(carol, A), WITHOUT(before));
  assert.deepEqual(await w.own(carol), ['-m10()', '+m10(200)']);
});
