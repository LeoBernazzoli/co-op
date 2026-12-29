// What was taken from a teammate goes with the commit that has it, to the branch that commit is moved to, and to no other one (#530).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git } from './helpers.mjs';
import { FILES, HELP, LIST, NOTE, setup, TWO } from './three.mjs';

const MINE = TWO.replace('  second,\n', '  secondOfBob,\n').replace('  fifthOfAll,\n', '  fifthOfAll(bob),\n');

/** Bob took alice's list on `main` by mistake, changed one line of it and one of his own next to it, and committed. */
async function wrong(t, his = MINE) {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, LIST, TWO);
  await g('checkout', '-q', '-B', 'main', 'origin/main');
  await w.adopt(bob, LIST, '--from', 'alice');
  if (his !== TWO) await w.write(bob, LIST, his);
  await w.commit(bob);
  return { ...w, g };
}

for (const [how, move] of Object.entries({
  'a branch made on it, and a reset': async ({ g }) => {
    await g('branch', 'feat/right');
    await g('reset', '-q', '--keep', 'origin/main');
    await g('checkout', '-q', 'feat/right');
  },
  'git cherry-pick, onto a branch with a commit of its own that co-op has looked at': async ({ g, bob, ...w }) => {
    await g('checkout', '-q', '-b', 'feat/right', 'origin/main');
    await w.write(bob, NOTE, 'export const note = 2\n');
    await w.commit(bob);
    assert.deepEqual(await w.stack(bob), {});
    await g('cherry-pick', 'main');
  },
  'a stash, onto a branch with a commit of its own, while the daemon was away': async ({ g, bob }) => {
    await g('checkout', '-q', '-b', 'feat/right', 'origin/main');
    await g('commit', '-q', '--allow-empty', '-m', 'his own');
    await g('checkout', '-q', 'main');
    await bob.stop();
    await g('reset', '-q', '--soft', 'HEAD~1');
    await g('stash', '-q');
    await g('checkout', '-q', 'feat/right');
    await g('stash', 'pop', '-q');
    await g('commit', '-qam', 'bob, again');
  },
})) {
  test(`what was taken goes with a commit that is moved by ${how}`, async (t) => {
    const w = await wrong(t);
    const { alice, bob, g } = w;
    await move(w);
    assert.deepEqual(await w.stack(bob), { alice: [LIST] });
    assert.deepEqual((await w.own(bob)).filter((line) => !/note/.test(line)), ['-  second,', '+  secondOfBob,', '-  fifthOfAll,', '+  fifthOfAll(bob),']);
    await w.commit(alice);
    await w.land(alice);
    assert.equal((await w.restack(bob)).status, 'done');
    assert.equal(await g('show', `HEAD:${LIST}`), MINE);
    assert.deepEqual(await w.stack(bob), {});
    await w.write(bob, HELP, 'export const help = 2\n');
    await w.commit(bob);
    assert.deepEqual(await w.stack(bob), {}, 'nor is it found again');
    await w.land(bob);
    assert.equal(await w.onMain(LIST), MINE);
  });
}

test('what was dropped stays dropped, though the commit is on two branches', async (t) => {
  const w = await wrong(t);
  const { bob, g } = w;
  await g('checkout', '-q', '-b', 'feat/right', 'origin/main');
  await g('commit', '-q', '--allow-empty', '-m', 'his own');
  await g('cherry-pick', 'main');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  await bob.coop('adopt', '--drop', '--all');
  await bob.stop();
  await g('commit', '-q', '--amend', '-m', 'bob, with a better message');
  assert.deepEqual(await w.stack(bob), {});
  await g('checkout', '-q', 'main');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
});

test('a branch without the version is not built on it: a teammate\'s, one with an earlier version, one with a part of it', async (t) => {
  // He committed her version as it is.
  const w = await wrong(t, TWO);
  const { alice, bob, g } = w;
  await w.commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:feat/hers');
  await g('fetch', '-q');
  await g('checkout', '-q', 'feat/hers');
  assert.deepEqual(await w.stack(bob), {}, 'hers, to have a look at it');
  // Only the first of two versions, or a part of one.
  await g('checkout', '-q', 'main');
  const next = TWO.replace('  third,\n', '  third,\n  extra,\n  another,\n');
  await w.write(alice, LIST, next);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await g('checkout', '-q', '-b', 'feat/first', 'origin/main');
  await g('cherry-pick', 'main~1');
  assert.deepEqual(await w.stack(bob), {}, 'the first version');
  await g('checkout', '-q', '-b', 'feat/part', 'origin/main');
  await w.write(bob, LIST, FILES[LIST].replace('  third,\n', '  third,\n  extra,\n  another,\n'));
  await w.commit(bob);
  assert.deepEqual(await w.stack(bob), {}, 'a part of the second');
  await g('checkout', '-q', '-b', 'feat/both', 'origin/main');
  await g('cherry-pick', 'main~1', 'main');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  // His own change alone, put on her branch: that is hers all the same.
  await g('checkout', '-q', 'main');
  await w.write(bob, LIST, next.replace('  second,\n', '  secondOfBob,\n'));
  await w.commit(bob);
  await w.commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:feat/hers-too');
  await g('fetch', '-q');
  await g('checkout', '-q', 'feat/hers-too');
  await g('cherry-pick', 'main');
  assert.deepEqual(await w.stack(bob), {}, 'hers, with a commit of his on it');
});
