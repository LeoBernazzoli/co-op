// `coop restack` where the changes of the two sides only touch (#235): both go in, and every place is named.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, run } from './helpers.mjs';
import { A, ADDS, BOB, LATER, MAIN, R, V1, all, swap, world } from './restack-keeps.mjs';

/** The line `ADDS` puts another one below, rewritten. */
const RENAMES = swap('m10()\n', 'm10(due)\n');
const both = (file) => swap('m10()\n', 'm10(due)\na10new()\n')(file);

for (const [what, first, last] of [['rewrites the line above what is there', ADDS, RENAMES], ['adds below a line rewritten there', RENAMES, ADDS]]) {
  test(`the branch that is merged last ${what}: a plain merge conflicts, coop restack joins the two and names the place`, async (t) => {
    const { alice, bob, carol, change, adopt, commit, land, read, seed } = await world(t);
    await change(bob, A, BOB);
    await adopt(alice, '--all', '--from', 'bob');
    await change(alice, A, last);
    await change(alice, R, last);
    // Carol builds on nobody, and is done before alice.
    await change(carol, A, first);
    await change(carol, R, first);
    for (const dev of [alice, bob, carol]) await commit(dev);
    await land(bob);
    await land(carol);
    assert.equal((await run('git', ['merge-tree', '--write-tree', 'HEAD', 'origin/main'], { cwd: alice.clone })).code, 1, 'a plain merge conflicts');

    const said = await alice.coop('restack');
    assert.equal(said.code, 0, said.stderr);
    assert.match(said.stdout, /A plain git merge stops at these places, where the two changes touch without changing the same line\. .*\n {2}src\/adds\.ts: lines 10-11\n {2}src\/rewrites\.ts: lines 10-11\nLook at each of them, and run the tests before you push\./);
    assert.doesNotMatch(said.stdout, /are not in your branch|not in the merge/);
    assert.equal(read(alice, A), all(BOB, both)(MAIN));
    assert.equal(read(alice, R), both(MAIN));
    assert.equal(await git(alice.clone, 'status', '--porcelain'), '');
    await land(alice);
    assert.equal(await git(seed, 'show', `HEAD:${R}`), both(MAIN));
  });
}

test('changes that touch are joined on top of the version that was taken, again after an earlier restack', async (t) => {
  const { alice, bob, carol, change, adopt, commit, land, read, restack } = await world(t);
  await change(bob, A, BOB);
  await change(carol, R, all(V1, BOB));
  await adopt(alice, '--all', '--from', 'bob');
  await adopt(alice, '--all', '--from', 'carol');
  // Right above and below what each of them does next.
  await change(alice, A, swap('b15()', 'b15(alice)'));
  await change(alice, R, swap('m16()', 'm16(alice)'));
  await change(bob, A, swap('b15()\n', 'b15()\nb15more()\n'));
  await change(carol, R, swap('b15()', 'b15(carol)'));
  for (const dev of [alice, bob, carol]) await commit(dev);

  await land(bob);
  const one = await restack(alice);
  assert.deepEqual([one.status, one.joined, one.undone], ['done', [{ path: A, places: [[15, 16]] }], []], one.error);
  assert.equal(read(alice, A), swap('m15()', 'b15(alice)\nb15more()')(MAIN));
  await land(carol);
  const two = await restack(alice);
  assert.deepEqual([two.status, two.joined, two.undone], ['done', [{ path: R, places: [[16, 17]] }], []], two.error);
  assert.equal(read(alice, R), all(V1, swap('m15()\nm16()', 'b15(carol)\nm16(alice)'))(MAIN));
});

for (const DATA of ['data.json', 'Card.vue']) test(`one file with a real conflict, or one that is not code, and nothing is written (${DATA})`, async (t) => {
  const { alice, bob, carol, change, adopt, commit, land, read, restack, seed } = await world(t);
  const json = (a, b) => `{\n  "a": ${a},\n  "b": ${b},\n  "c": 3\n}\n`;
  const data = async (value) => {
    writeFileSync(join(seed, DATA), value);
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'data');
    await git(seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const dev of [alice, bob, carol]) await git(dev.clone, 'fetch', '-q');
  };
  await data(json(1, 2));
  for (const dev of [alice, bob, carol]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await change(bob, A, BOB);
  await adopt(alice, '--all', '--from', 'bob');
  await change(alice, A, RENAMES);
  await change(alice, R, LATER);
  await change(carol, A, ADDS);
  await change(carol, R, swap('m20()', 'c20()'));
  for (const dev of [alice, bob, carol]) await commit(dev);
  await land(bob);
  await land(carol);
  const before = await git(alice.clone, 'rev-parse', 'HEAD');
  const real = await restack(alice);
  assert.deepEqual([real.code, real.status, real.conflicts.map((c) => c.path), real.joined], [1, 'conflicts', [A, R], []]);

  // Without it, a file whose neighbouring lines both changed, then a file git is told not to merge.
  // Not with `change`: the file is then as on main, so it leaves the board and nobody can wait to see it there.
  writeFileSync(join(alice.clone, R), swap('b20()', 'c20()')(read(alice, R)));
  writeFileSync(join(alice.clone, DATA), json(1, 'true'));
  await commit(alice);
  await data(json('false', 2));
  const inData = await restack(alice);
  assert.deepEqual([inData.status, inData.conflicts.map((c) => c.path)], ['conflicts', [DATA, A]]);
  assert.notEqual(await git(alice.clone, 'rev-parse', 'HEAD'), before);
  writeFileSync(join(alice.clone, DATA), json(1, 2));
  writeFileSync(join(alice.clone, '.gitattributes'), `${A} -merge\n`);
  await commit(alice);
  const unmerged = await restack(alice);
  assert.deepEqual([unmerged.status, unmerged.conflicts.map((c) => c.path)], ['conflicts', [A]]);
  // Without that rule, it goes in.
  await git(alice.clone, 'rm', '-qf', '.gitattributes');
  await commit(alice);
  const done = await restack(alice);
  assert.deepEqual([done.status, done.joined.map((file) => file.path)], ['done', [A]], done.error);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), '');
});
