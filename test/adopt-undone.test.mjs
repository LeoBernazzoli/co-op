// The record of what a branch took from a teammate stays true (#187): when git undoes it, when the branch gets
// another name, during a rebase, and when the teammate is on another branch for a moment.
// In three files, so that CI can run them on different machines: a new test goes into the shortest.
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GONE, isUndone, movedAway, undonePart } from '../packages/daemon/src/stack.ts';
import { git } from './helpers.mjs';
import { FILES, FRESH, HELP, LIST, NEW, NOTE, said, setup, text, TWO } from './three.mjs';

test('an adoption is undone when nothing of it is left and what it replaced is back', () => {
  const [fork, taken] = [text('one()', 'two()', 'three()'), text('one()', 'TWO()', 'three()', 'four()')];
  assert.equal(isUndone(fork, taken, fork), true);
  assert.equal(isUndone(fork, taken, text('zero()', 'one()', 'two()', 'three()')), true, 'and something else was done');
  assert.equal(isUndone(fork, taken, taken), false);
  assert.equal(isUndone(fork, taken, text('one()', 'TWO(more)', 'three()', 'four()')), false, 'built on');
  assert.equal(isUndone(fork, taken, null), false, 'deleted here');
  // That all of an addition was rewritten looks the same as that it was undone and written anew.
  assert.equal(isUndone(fork, text('one()', 'two()', 'added()', 'three()'), text('one()', 'two()', 'other()', 'three()')), false);
  assert.equal(isUndone(null, taken, null), true);
  assert.equal(isUndone(fork, GONE, fork), true);
});

test('what was undone of a version comes back with main, and what was moved or rewritten does not', async () => {
  const fork = text('one()', 'two()', 'three()', 'four()', 'five()', 'six()');
  const taken = fork.replace('one()', 'ONE()').replace('five()', 'FIVE()').replace('three()', 'three()\nadded()');
  const nowhere = async () => [];
  assert.deepEqual(await undonePart(fork, taken, taken.replace('ONE()', 'one()'), taken, nowhere), { text: taken, lost: false });
  assert.deepEqual(await undonePart(fork, taken, taken.replace('ONE()', 'ONE(more)'), taken, nowhere), { lost: false });
  // One place of two undone, the other undone and written anew: nothing of it stands.
  assert.deepEqual(await undonePart(fork, fork.replace('one()', 'ONE()').replace('five()', 'FIVE()'), fork.replace('five()', 'mine()'), taken, nowhere), { text: null, lost: false });
  // Next to a line of this branch: git cannot tell the two apart, so it is said.
  assert.deepEqual(await undonePart(fork, taken, taken.replace('ONE()\ntwo()', 'one()\nTWO()'), taken, nowhere), { lost: true });
  // An addition taken out while the rest stands may have been meant.
  assert.deepEqual(await undonePart(fork, taken, taken.replace('added()\n', ''), taken, nowhere), { lost: true });
  // Moved within the file, and to another one.
  const adds = fork.replace('three()', 'three()\nadded()');
  assert.deepEqual(await undonePart(fork, adds, `added()\n${fork}`, adds, nowhere), { lost: false });
  assert.deepEqual(await undonePart(fork, adds, fork.replace('six()', 'six(more)'), adds, async () => [{ before: null, now: 'added()\n' }]), { lost: true });
  assert.equal(movedAway(FRESH, null, [{ before: 'a()\n', now: `a()\n${FRESH}` }]), true);
  assert.equal(movedAway(FRESH, null, [{ before: FRESH, now: FRESH }]), false);
});

test('restack keeps what a teammate merged, however the adoption was undone', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(alice, LIST, TWO);
  await w.write(alice, NEW, FRESH);
  const g = (...args) => git(bob.clone, ...args);
  const undo = {
    reset: async () => (await g('add', '-A'), await g('reset', '-q', '--hard')),
    stash: () => g('stash', '-q', '-u'),
    checkout: async () => (await w.commit(bob), await g('checkout', 'main', '--', HELP, LIST), await g('rm', '-q', NEW), await w.commit(bob)),
    revert: async () => (await w.commit(bob), await g('revert', '--no-edit', 'HEAD')),
    recreate: async () => (await w.commit(bob), await g('checkout', '-q', 'main'), await g('branch', '-qD', 'feat/recreate'), await g('checkout', '-q', '-b', 'feat/recreate')),
    // One file of three, and one place of two in another; that one with a line of his own.
    part: async () => (await g('checkout', 'main', '--', HELP), writeFileSync(join(bob.clone, LIST), TWO.replace('firstOfAll', 'first').replace('third,', 'thirdOfBob,'))),
    // Undone, and then something else in the same file.
    edited: async () => (await g('stash', '-q', '-u'), writeFileSync(join(bob.clone, LIST), FILES[LIST].replace('third,', 'thirdOfBob,'))),
  };
  for (const [way, how] of Object.entries(undo)) {
    await g('checkout', '-q', 'main');
    await g('checkout', '-q', '-b', `feat/${way}`);
    await w.adopt(bob, '--all', '--from', 'alice');
    await how();
    writeFileSync(join(bob.clone, NOTE), `export const note = '${way}'\n`);
    await w.commit(bob);
    await bob.who();
  }
  await w.commit(alice);
  await w.land(alice);
  for (const way of Object.keys(undo)) {
    await g('checkout', '-q', `feat/${way}`);
    const result = await w.restack(bob);
    assert.equal(result.status, 'done', `${way}: ${result.error}`);
    assert.equal(w.read(bob, HELP), 'export const help = 2\n', way);
    assert.equal(w.read(bob, LIST), ['part', 'edited'].includes(way) ? TWO.replace('third,', 'thirdOfBob,') : TWO, way);
    assert.equal(w.read(bob, NEW), FRESH, way);
    assert.equal(w.read(bob, NOTE), `export const note = '${way}'\n`);
    assert.deepEqual(result.undone.map((file) => [file.path, file.kept]), [[HELP, true], [LIST, true], ...(way === 'part' ? [] : [[NEW, true]])], way);
    assert.deepEqual(await w.stack(bob), {});
  }
});

test('restack does not bring back what was deleted, moved or rewritten on purpose, and says what it cannot tell', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, NEW, FRESH);
  await w.write(alice, LIST, FILES[LIST].replace('  second,\n', '  second,\n  extra,\n').replace('  fourth,\n', '  fourth,\n  another,\n'));
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.adopt(bob, '--all', '--from', 'alice');
  rmSync(join(bob.clone, NEW));
  writeFileSync(join(bob.clone, 'src/moved.ts'), FRESH);
  const mine = w.read(bob, LIST).replace('  another,\n', '');
  writeFileSync(join(bob.clone, LIST), mine);
  writeFileSync(join(bob.clone, HELP), 'export const help = 3\n');
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  const told = await bob.coop('restack');
  assert.equal(told.code, 0, told.stderr);
  assert.match(told.stdout, /src\/list\.ts: lines of alice that are on origin\/main are not in your branch.*git diff origin\/main -- src\/list\.ts/);
  assert.equal(existsSync(join(bob.clone, NEW)), false);
  assert.equal(w.read(bob, LIST), mine);
  assert.equal(w.read(bob, HELP), 'export const help = 3\n');
});

test('restack --landed keeps a new file that is not on main', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, NEW, FRESH);
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);
  rmSync(join(alice.clone, NEW));
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob, '--landed')).status, 'done');
  assert.equal(w.read(bob, NEW), FRESH);
});
