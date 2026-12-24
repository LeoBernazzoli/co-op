// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { droppedByBase, snapshotHash } from '../packages/daemon/src/stack.ts';
import { git } from './helpers.mjs';
import { A, ADDS, all, BOB, givesUp, LATER, MAIN, MINE, named, R, swap, V1, world } from './restack-keeps.mjs';

test('lines rewritten in the place of a teammate’s merge, whatever git did next: switched away and back, unstaged, or adopted right after a switch', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.write(alice, A, all(ADDS)(MAIN));
  await git(bob.clone, 'checkout', '-q', '--detach', 'HEAD~1');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/again', 'origin/main');
  await w.adopt(bob, A, '--from', 'alice');
  await w.change(bob, A, swap('a10new()', 'b10new()'));
  await git(bob.clone, 'add', '-A');
  await git(bob.clone, 'reset', '-q');
  await w.commit(bob);
  await git(bob.clone, 'checkout', '-q', '--detach', 'HEAD~1');
  await git(bob.clone, 'checkout', '-q', '-');
  await w.lands(alice, bob);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, A), all(ADDS, swap('a10new()', 'b10new()'))(MAIN));
});

test('a branch made again under its own name went back, and so did what it had given on', async (t) => {
  const w = await world(t);
  const { alice, bob, carol } = w;
  await w.change(alice, A, V1);
  await w.adopt(bob, A, '--from', 'alice');
  await w.change(bob, A, BOB);
  await w.commit(bob);
  const first = (await git(bob.clone, 'rev-parse', 'HEAD')).trim();
  await w.change(alice, A, ADDS);
  await w.adopt(bob, A, '--from', 'alice');
  await w.commit(bob);
  await w.adopt(carol, A, '--from', 'bob');
  await w.change(carol, A, swap('m18()', 'c18()'));
  await git(bob.clone, 'checkout', '-q', '-B', 'feat/bob', 'origin/main');
  await git(bob.clone, 'cherry-pick', first);
  await w.change(bob, A, LATER);
  await w.lands(carol, bob);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, A), all(V1, ADDS, BOB, LATER, swap('m18()', 'c18()'))(MAIN));
});

test('work undone after it was committed, then a merge of main given up: what the teammate landed comes with main', async (t) => {
  const w = await world(t);
  const { alice, bob, carol } = w;
  await w.change(alice, A, V1);
  await w.adopt(bob, A, '--from', 'alice');
  await w.commit(bob);
  await git(bob.clone, 'checkout', 'origin/main', '--', A);
  await w.change(bob, A, LATER);
  await w.adopt(carol, A, '--from', 'bob');
  await w.lands(alice, bob);
  await givesUp.merge(bob);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, A), all(V1, LATER)(MAIN), JSON.stringify(result));
});

for (const how of ['merge', 'rebase']) {
  test(`a ${how} of main that is given up after its commit leaves what was taken and given as it was`, async (t) => {
    const w = await world(t);
    const { alice, bob, carol } = w;
    await w.change(alice, A, V1);
    await w.change(alice, R, V1);
    await w.adopt(bob, '--all', '--from', 'alice');
    for (const file of [A, R]) await w.change(bob, file, BOB);
    await w.commit(bob);
    const [own, record] = [await w.own(bob), () => JSON.parse(readFileSync(join(bob.clone, '.git/coop/stack.json'), 'utf8')).branches['feat/bob']];
    const before = record();
    await w.lands(alice, bob);
    await givesUp[how](bob, async () => assert.equal(record().adopted.length, 0, 'it landed'));
    assert.deepEqual(record().adopted.map(({ path, baseHash, fork }) => [path, baseHash, fork]), before.adopted.map(({ path, baseHash, fork }) => [path, baseHash, fork]));
    assert.deepEqual(await w.own(bob), own);
    await w.adopt(carol, '--all', '--from', 'bob');
    // The merge that a restack makes can be given up like any other.
    for (const again of [true, false]) {
      const result = await w.restack(bob);
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.deepEqual(result.undone, []);
      for (const file of [A, R]) assert.equal(w.read(bob, file), all(V1, BOB)(MAIN));
      if (again) await git(bob.clone, 'reset', '-q', '--hard', 'HEAD^');
    }
  });
}

test('a version given during a merge of main that is then given up brings none of main’s lines into the base', async (t) => {
  const w = await world(t);
  const { alice, bob, carol } = w;
  await w.change(bob, A, MINE);
  await w.commit(bob);
  await w.change(alice, A, V1);
  await w.lands(alice, bob);
  await git(carol.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await givesUp.merge(bob, () => w.adopt(carol, A, '--from', 'bob'));
  await w.change(carol, A, swap('b20()', 'c20()'));
  await w.lands(carol, bob);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, A), all(V1, MINE, swap('b20()', 'c20()'))(MAIN), JSON.stringify(result));
});

test('a record that is wrong about what was given: the lines of main that the merge then lacks are named', async (t) => {
  const w = await world(t);
  const { alice, bob, carol } = w;
  await w.change(alice, A, V1);
  await w.change(bob, A, BOB);
  await w.commit(bob);
  await w.adopt(carol, A, '--from', 'bob');
  await bob.stop();
  // As if alice's lines had been in it, which this branch never had.
  const [folder, wrong] = [join(bob.clone, '.git/coop'), all(V1, BOB)(MAIN)];
  const saved = JSON.parse(readFileSync(join(folder, 'stack.json'), 'utf8'));
  for (const item of saved.branches['feat/bob'].served) item.hash = snapshotHash(wrong);
  writeFileSync(join(folder, 'stack.json'), JSON.stringify(saved));
  writeFileSync(join(folder, 'snapshots', snapshotHash(wrong)), wrong);
  await w.lands(alice, bob);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.doesNotMatch(w.read(bob, A), /a3\(\)/, 'only the net can tell');
  assert.deepEqual(named(result, false), [A]);
});

test('a line of main that only the base takes out is told apart from one that this branch rewrote, or a commit of it had', async () => {
  const main = V1(MAIN);
  const told = (mine, result, commits = []) => droppedByBase(MAIN, mine, main, result, async () => commits);
  assert.equal(await told(BOB(MAIN), BOB(MAIN)), true, 'it never had them');
  assert.equal(await told(BOB(MAIN), all(V1, BOB)(MAIN)), false, 'nothing is missing');
  assert.equal(await told(BOB(MAIN), BOB(MAIN), [main]), false, 'a commit had them');
  const own = all(swap('m3()\nm4()\nm5()\nm6()', 'b3()'), BOB)(MAIN);
  assert.equal(await told(own, own), false, 'it wrote its own there');
  assert.equal(await told(all(swap('m3()\n', 'b3()\n'), BOB)(MAIN).replace('b3()\nm4()\nm5()\nm6()', 'b3()\nm6()'), own), true, 'one of them is apart from what it wrote');
});
