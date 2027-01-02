// The record of what a branch took from a teammate stays true (#187): when git undoes it, when the branch gets
// another name, during a rebase, and when the teammate is on another branch for a moment.
// In three files, so that CI can run them on different machines: a new test goes into the shortest.
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GONE, isUndone, movedAway, undonePart } from '../packages/daemon/src/stack.ts';
import { git, waitFor } from './helpers.mjs';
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
  assert.equal(isUndone(fork, GONE, text('one()', 'mine()', 'three()'), false, true), true, 'and a line changed since');
  assert.equal(isUndone(fork, GONE, text('one()', 'mine()', 'more()'), false, true), false, 'a new file');
  assert.equal(isUndone(fork, GONE, text('one()', 'mine()', 'three()')), false, 'it stayed beside the deletion');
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

test('a new file that is renamed before the merge is not called one that still waits (#388)', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(alice, NEW, FRESH);
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(carol, LIST, TWO);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.adopt(bob, LIST, '--from', 'carol');
  await w.commit(bob);
  await git(carol.clone, 'checkout', '-q', '--', LIST);
  await w.adopt(carol, NEW, '--from', 'alice');
  await w.commit(carol);
  await w.commit(alice);
  await git(alice.clone, 'mv', NEW, 'src/newer.ts');
  await w.commit(alice);
  await w.land(alice);
  const absent = /src\/new\.ts: not on origin\/main at all\. If all of the branch it was taken from is merged, it was renamed or dropped there: .* coop adopt --drop <file>\. If not, it comes with that merge\./;
  const { stdout } = await bob.coop('restack');
  assert.match(stdout, absent);
  assert.match(stdout, /src\/list\.ts: as far as this checkout knows, carol no longer changes it, and origin\/main does not have what you took\. /, 'what carol changed in a file that is on main, and put back');
  assert.doesNotMatch(stdout, /still wait/);
  // All that she took is that file: said once she says that it is merged.
  assert.doesNotMatch((await carol.coop('restack')).stderr, absent);
  assert.match((await carol.coop('restack', '--landed', 'alice')).stderr, absent);
  // As it says: nothing is left to wait for.
  await git(carol.clone, 'rm', '-q', NEW);
  await w.commit(carol);
  await carol.coop('adopt', '--drop', NEW);
  assert.deepEqual(await w.stack(carol), {});
});

test('what a teammate gives up after it was taken is not called work that waits for her: this branch brings it to main', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);
  await git(alice.clone, 'commit', '-qm', 'help', '--', HELP);
  await w.land(alice);
  const early = (await bob.coop('restack')).stdout;
  assert.match(early, /1 file still waits for the other branch\./);
  assert.doesNotMatch(early, /no longer changes/);

  await git(alice.clone, 'checkout', '-q', '--', LIST);
  await alice.who();
  await waitFor(async () => !(await bob.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === LIST)), { what: 'alice to have given it up' });
  await w.write(carol, NOTE, 'export const note = 2\n');
  await w.commit(carol);
  await w.land(carol);
  const { stderr } = await bob.coop('restack');
  assert.match(stderr, /src\/list\.ts: as far as this checkout knows, alice no longer changes it, and origin\/main does not have what you took\. If it is merged by now: git fetch and run this again\. If it was given up, it reaches origin\/main with your branch: .* coop adopt --drop <file>\./);
  assert.doesNotMatch(stderr, /The other branch goes first/);
  // As it says.
  await git(bob.clone, 'checkout', '-q', 'origin/main', '--', LIST);
  await w.commit(bob);
  await bob.coop('adopt', '--drop', LIST);
  assert.deepEqual(await w.stack(bob), {});
  assert.deepEqual(await w.own(bob), []);
});

// Bob goes back to his last commit, which has an older version of alice's file: only what he wrote is his (#281).
const LONG = FILES[LIST].replace('  second,\n', '  second,\n  extra,\n  another,\n');

test('git took a newer version back, and he had taken out before it a line that it takes out too', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, LIST, LONG);
  await w.write(bob, LIST, FILES[LIST].replace('  fifth,\n', ''));
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await w.write(alice, LIST, LONG.replace('  extra,\n', '').replace('  fifth,\n', ''));
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.doesNotMatch(w.read(bob, LIST), /extra/);
  await git(bob.clone, 'reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), ['-  fifth,']);
  // Also when that commit gets another id, and when he goes on from there (#517).
  await git(bob.clone, 'commit', '-q', '--amend', '-m', 'said better');
  assert.deepEqual(await w.own(bob), ['-  fifth,'], 'amended');
  writeFileSync(join(w.seed, NOTE), 'export const note = 2\n');
  await git(w.seed, 'commit', '-qam', 'main');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'pull', '-q', '--rebase', 'origin', 'main');
  assert.deepEqual(await w.own(bob), ['-  fifth,'], 'rebased');
  await w.write(bob, LIST, w.read(bob, LIST).replace('  first,\n', '  firstOfBob,\n'));
  assert.deepEqual(await w.own(bob), ['-  first,', '+  firstOfBob,', '-  fifth,'], 'changed');
  await w.commit(bob);
  assert.deepEqual(await w.own(bob), ['-  first,', '+  firstOfBob,', '-  fifth,'], 'committed');
  // What she took out goes out of his branch with her merge.
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, LIST), FILES[LIST].replace('  first,\n', '  firstOfBob,\n').replace('  second,\n', '  second,\n  another,\n').replace('  fifth,\n', ''));
});

test('git took both versions back at once, and he had taken out before them a line that the second takes out too (#517)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(bob, LIST, FILES[LIST].replace('  fifth,\n', ''));
  await w.commit(bob);
  for (const text of [LONG, FILES[LIST].replace('  second,\n', '').replace('  fifth,\n', '')]) {
    await w.write(alice, LIST, text);
    await w.adopt(bob, LIST, '--from', 'alice');
  }
  assert.doesNotMatch(w.read(bob, LIST), /second/);
  await git(bob.clone, 'reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), ['-  fifth,']);
});

test('git took back a line that he had taken out and she then did too: it is hers again (#517)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, LIST, LONG);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  const less = LONG.replace('  extra,\n', '');
  await w.write(bob, LIST, less);
  await w.write(alice, LIST, less);
  await w.adopt(bob, LIST, '--from', 'alice');
  await git(bob.clone, 'reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), []);
});

test('git took a newer version back, and an earlier commit of his, reverted since, had taken out the same line', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, LIST, LONG);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.write(bob, LIST, LONG.replace('  another,\n', '  anotherOfBob,\n'));
  await w.commit(bob);
  await git(bob.clone, 'revert', '--no-edit', 'HEAD');
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await w.write(alice, LIST, LONG.replace('  another,\n', ''));
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.doesNotMatch(w.read(bob, LIST), /another/);
  await git(bob.clone, 'reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), []);
  // Also when he goes on from there.
  await w.write(bob, LIST, LONG.replace('  fifth,\n', '  fifthOfBob,\n'));
  assert.deepEqual(await w.own(bob), ['-  fifth,', '+  fifthOfBob,']);
});

test('git took a deletion back, and an earlier commit of his had deleted the file too', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, LIST, LONG);
  await w.adopt(bob, LIST, '--from', 'alice');
  rmSync(join(bob.clone, LIST));
  await w.commit(bob);
  await git(bob.clone, 'checkout', 'main', '--', LIST);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  rmSync(join(alice.clone, LIST));
  await alice.who();
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.equal(existsSync(join(bob.clone, LIST)), false);
  await git(bob.clone, 'reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), []);
});

test('she goes back to an earlier version of hers: what he had taken out himself before is still shown as his', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const take = async (text) => {
    await w.write(alice, LIST, text);
    await w.adopt(bob, LIST, '--from', 'alice');
  };
  const more = LONG.replace('  fourth,\n', '  fourth,\n  more,\n');
  // He takes out what the first version added, or what the second did.
  await take(LONG);
  await w.commit(bob);
  await w.write(bob, LIST, FILES[LIST].replace('  first,\n', ''));
  await w.commit(bob);
  await take(more);
  await w.commit(bob);
  const mine = w.read(bob, LIST);
  await take(LONG);
  await w.commit(bob);
  await w.write(bob, LIST, mine);
  assert.deepEqual(await w.own(bob), ['-  first,', '-  extra,', '-  another,', '+  more,']);

  await git(bob.clone, 'checkout', '-q', '-f', '-b', 'feat/second', 'main');
  for (const text of [LONG, more]) {
    await take(text);
    await w.commit(bob);
  }
  await w.write(bob, LIST, LONG.replace('  first,\n', ''));
  await w.commit(bob);
  await take(more.replace('  fifth,\n', '  fifth,\n  last,\n'));
  await w.commit(bob);
  await take(more);
  assert.deepEqual(await w.own(bob), ['-  first,', '-  more,']);

  // The one in between not committed, and without the line that he took out too: git goes back to his last commit, which has hers (#517).
  await git(bob.clone, 'checkout', '-q', '-f', '-b', 'feat/third', 'main');
  await w.write(bob, LIST, FILES[LIST].replace('  fifth,\n', ''));
  await take(LONG);
  await w.commit(bob);
  await take(LONG.replace('  extra,\n', '  extraMore,\n').replace('  fifth,\n', ''));
  await take(LONG);
  assert.deepEqual(await w.own(bob), []);
  await git(bob.clone, 'reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), ['-  fifth,']);
});
