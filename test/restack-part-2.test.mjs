// restack-part.test.mjs goes on here: only a part of a teammate's work is on main, or comes through somebody else (#263).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git } from './helpers.mjs';
import { A, all, LATER, R, swap } from './restack-keeps.mjs';
import { ABOVE, FN, MAIN, MISSING, MORE, MOST, onMain, OTHER, start, THEIRS, THIRD, WITHOUT } from './restack-part.mjs';
import { HELP } from './three.mjs';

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

test('he reworked his function after she took it, and somebody lands that one file before him: the restack that only waits says too that git would have the rest of it twice (#907)', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, THEIRS);
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  const mine = swap('m15()', 'm15(alice)');
  await w.change(alice, A, mine);
  await w.commit(alice);
  const reworked = all(WITHOUT, swap(`\n\n${FN}`, 'audited(items)\nitems.remove()\nreturn_items()\n'));
  await w.change(bob, A, reworked);
  await onMain(w, A, () => w.read(bob, A));
  const hers = w.read(alice, A);
  const refused = await alice.coop('restack');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /^(coop: )?git would put lines that this branch and origin\/main both have there twice, without a conflict: src\/adds\.ts\.\n[^]*Nothing was changed\.\n.*coop restack --landed bob\.\n/);
  assert.equal(w.read(alice, A), hers);
  // It says so because it is so.
  const plain = (await git(alice.clone, 'merge-tree', '--write-tree', 'HEAD', 'origin/main')).trim();
  assert.equal((await git(alice.clone, 'show', `${plain}:${A}`)).split('items.remove()').length, 3);

  await w.commit(bob);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'conflicts');
  const result = await w.restack(alice, '--landed', 'bob');
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(alice, A), all(THEIRS, reworked, mine)(MAIN));
});

test('two lines of his that he moved before a first part of his work was merged: git would have them twice, and nothing is written (#417)', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const PAIR = 'open_new()\nclose_new()\n';
  await w.change(bob, A, all(swap('m4()\n', `m4()\n${PAIR}`), MOST));
  await w.change(bob, R, LATER);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, ABOVE);
  await w.commit(alice);
  await onMain(w, A, swap('m7()\n', `m7()\n${PAIR}`));
  await onMain(w, R, LATER);
  const hers = w.read(alice, A);
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.conflicts, result.missing], ['conflicts', [{ path: A, count: 0 }], MISSING], JSON.stringify(result));
  assert.equal(w.read(alice, A), hers);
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

test('she built on his function, and somebody lands it reworked before him: he waits for nobody, and is told that the plain merge leaves the rest of it twice (#912)', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, THEIRS);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, swap('m20()', 'm20(alice)'));
  await w.commit(alice);
  const says = async () => {
    const { code, stderr } = await bob.coop('restack');
    assert.equal(code, 1);
    assert.match(stderr, /^(coop: )?this branch waits for nobody: alice built on it.*\n[^]*Your branch goes first/);
    return stderr;
  };
  // Where that merge is clean, it is all he needs.
  await onMain(w, A, ABOVE);
  const clean = await says();
  assert.doesNotMatch(clean, /twice|conflict/);

  await onMain(w, A, all(THEIRS, WITHOUT, swap(`\n\n${FN}`, 'audited(items)\nitems.remove()\nreturn_items()\n')));
  assert.match(await says(), /\nIn src\/adds\.ts that merge leaves lines twice that your branch and origin\/main both have, without a conflict\. Make it with git merge --no-commit origin\/main, and where that is the same code twice, take one copy out before you commit\.\n/);
  // It says so because it is so; and the way out, as it is printed.
  await git(bob.clone, 'merge', '-q', '--no-commit', 'origin/main');
  assert.equal(w.read(bob, A).split('items.remove()').length, 3);
});
