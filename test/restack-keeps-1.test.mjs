// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git } from './helpers.mjs';
import { A, ADDS, all, BOB, LATER, MAIN, N, named, R, REWRITES, swap, text, V1, world } from './restack-keeps.mjs';

for (const first of ['bob', 'alice']) {
  test(`a line taken out on purpose, in a commit after the one that has it, stays out: ${first} lands first`, async (t) => {
    const w = await world(t);
    const { alice, bob } = w;
    for (const file of [A, R]) await w.change(alice, file, V1);
    await w.adopt(bob, '--all', '--from', 'alice');
    for (const file of [A, R]) await w.change(bob, file, BOB);
    await w.commit(bob);
    await w.change(alice, A, ADDS);
    await w.change(alice, R, REWRITES);
    await w.adopt(bob, '--all', '--from', 'alice');
    await w.commit(bob);
    await w.change(bob, A, swap('a10new()\n', ''));
    await w.change(bob, R, all(swap('a10w()', 'm10()'), LATER));
    await w.commit(bob);
    for (const dev of [alice, bob]) await dev.who();
    const [one, other] = first === 'bob' ? [bob, alice] : [alice, bob];
    await w.lands(one, other);
    const result = await w.restack(other);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.doesNotMatch(w.read(other, A), /a10new/);
    assert.match(w.read(other, A), /a3\(\)[^]*b15/);
    // A line changed back is one that git may have put back: it comes as on main, and that is said.
    if (first === 'bob') assert.doesNotMatch(w.read(other, R), /a10w/);
    assert.deepEqual([...named(result, false), ...named(result, true)].sort(), [A, R]);
  });
}

test('a version that git took back is not built on, whatever is edited next, and what it added comes with main', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, V1);
  await w.write(alice, N, text(['n1()', 'n2()', 'n3()', 'n4()']));
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, A, BOB);
  await w.commit(bob);
  await w.change(alice, A, ADDS);
  await w.change(alice, N, (file) => `${file}n5()\n`);
  // An edit that no commit has, so that not even the text of the last commit is what it was.
  await w.change(bob, A, swap('m17()', 'temp()'));
  await w.adopt(bob, '--all', '--from', 'alice');
  await git(bob.clone, 'reset', '-q', '--hard');
  await w.change(bob, A, LATER);
  await w.change(bob, N, (file) => `b0()\n${file}`);
  await w.lands(alice, bob);
  const result = await w.restack(bob);
  assert.equal(w.read(bob, A), all(V1, ADDS, BOB, LATER)(MAIN), JSON.stringify(result));
  assert.equal(w.read(bob, N), text(['b0()', 'n1()', 'n2()', 'n3()', 'n4()', 'n5()']));
  assert.deepEqual(named(result, false), []);
});

for (const scanned of [true, false]) {
  test(`what the author added after the version that was merged is kept, or its file is named: his checkout ${scanned ? 'said' : 'never said'} that he went back`, async (t) => {
    const w = await world(t);
    const { alice, bob } = w;
    await w.change(alice, A, V1);
    await w.write(alice, N, text(['n1()', 'n2()', 'n3()', 'n4()']));
    await w.adopt(bob, '--all', '--from', 'alice');
    await w.change(bob, A, BOB);
    await w.change(bob, N, (file) => `b0()\n${file}`);
    await w.commit(bob);
    await w.change(alice, A, ADDS);
    await w.change(alice, N, (file) => `${file}n5()\n`);
    await w.adopt(bob, '--all', '--from', 'alice');
    if (!scanned) await bob.stop();
    await git(bob.clone, 'reset', '-q', '--hard');
    if (scanned) {
      // A look while the file is exactly as it was: what is edited after it changes nothing.
      await bob.who();
      await w.change(bob, A, LATER);
      await bob.who();
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    await w.lands(bob, alice);
    const result = await w.restack(alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    if (!scanned) assert.deepEqual(result.undone, [A, N].map((path) => ({ path, user: 'bob', kept: false, yours: true })));
    else {
      assert.equal(w.read(alice, A), all(V1, ADDS, BOB, LATER)(MAIN));
      assert.equal(w.read(alice, N), text(['b0()', 'n1()', 'n2()', 'n3()', 'n4()', 'n5()']));
      // A reset may leave the files as they are, so who took the lines out is not known.
      assert.deepEqual(result.undone, [A, N].map((path) => ({ path, user: 'bob', kept: true, yours: true })));
    }
  });
}

for (const first of ['bob', 'alice']) {
  test(`back to the first of six versions: every line of the later ones is kept, ${first} lands first`, async (t) => {
    const w = await world(t);
    const { alice, bob } = w;
    for (const file of [A, R]) await w.change(alice, file, V1);
    await w.adopt(bob, '--all', '--from', 'alice');
    for (const file of [A, R]) await w.change(bob, file, BOB);
    await w.commit(bob);
    const more = [8, 10, 12, 17, 20];
    for (const n of more) {
      await w.change(alice, A, swap(`m${n}()\n`, `m${n}()\na${n}new()\n`));
      await w.change(alice, R, swap(`m${n}()\n`, `a${n}w()\n`));
      await w.adopt(bob, '--all', '--from', 'alice');
    }
    await git(bob.clone, 'reset', '-q', '--hard');
    await bob.who();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const [one, other] = first === 'bob' ? [bob, alice] : [alice, bob];
    await w.lands(one, other);
    const result = await w.restack(other);
    assert.equal(result.status, 'done', JSON.stringify(result));
    for (const n of more) assert.ok(w.read(other, A).includes(`a${n}new()`) && w.read(other, R).includes(`a${n}w()`), `${n}: ${JSON.stringify(result)}`);
    for (const file of [A, R]) assert.match(w.read(other, file), /b15/);
  });
}
