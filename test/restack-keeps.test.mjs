// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
// In four files, so that CI can run them on different machines: a new test goes into the shortest.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { A, ADDS, all, BOB, LATER, MAIN, named, R, REWRITES, swap, V1, world } from './restack-keeps.mjs';

for (const between of ['nothing', 'a stash, a merge of main and its pop', 'an unstage, a commit and a merge of main']) {
  for (const first of ['bob', 'alice']) {
    test(`a line changed back in an edit of its own is named, whatever git did around it: ${between}, ${first} lands first`, async (t) => {
      const w = await world(t);
      const { alice, bob } = w;
      for (const file of [A, R]) await w.change(alice, file, V1);
      await w.adopt(bob, '--all', '--from', 'alice');
      for (const file of [A, R]) await w.change(bob, file, BOB);
      await w.commit(bob);
      await w.change(alice, A, ADDS);
      await w.change(alice, R, REWRITES);
      await w.adopt(bob, '--all', '--from', 'alice');
      const main = async () => {
        for (const file of [A, R]) writeFileSync(join(w.seed, file), swap('m23()', 'z23()')(w.read({ clone: w.seed }, file)));
        await git(w.seed, 'commit', '-qam', 'main');
        await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
        await git(bob.clone, 'fetch', '-q');
      };
      const takesOut = async () => {
        await w.change(bob, A, swap('a10new()\n', ''));
        await w.change(bob, R, swap('a10w()', 'm10()'));
        await bob.who();
        for (const file of [A, R]) await w.change(bob, file, LATER);
      };
      if (between === 'nothing') await takesOut();
      else {
        await main();
        if (between.startsWith('an')) {
          await takesOut();
          await git(bob.clone, 'add', '-A');
          await git(bob.clone, 'reset', '-q');
          await w.commit(bob);
        } else await git(bob.clone, 'stash', '-q');
        await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
        if (between.startsWith('a stash')) {
          await git(bob.clone, 'stash', 'pop', '-q');
          await takesOut();
        }
      }
      for (const dev of [alice, bob]) await dev.who();
      const [one, other] = first === 'bob' ? [bob, alice] : [alice, bob];
      await w.lands(one, other);
      const result = await w.restack(other);
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.deepEqual([...new Set(result.undone.map((file) => file.path))].sort(), [A, R], JSON.stringify(result));
    });
  }
}

test('a line of a teammate rewritten after a stash, a merge of main and its pop: it merges, and is named', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, V1);
  await w.adopt(bob, A, '--from', 'alice');
  await w.commit(bob);
  await w.change(alice, A, ADDS);
  await w.adopt(bob, A, '--from', 'alice');
  writeFileSync(join(w.seed, A), swap('m23()', 'z23()')(MAIN));
  await git(w.seed, 'commit', '-qam', 'main');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'stash', '-q');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await git(bob.clone, 'stash', 'pop', '-q');
  await w.change(bob, A, swap('a10new()', 'b10new()'));
  await w.lands(alice, bob);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, A), all(V1, ADDS, swap('a10new()', 'b10new()'), swap('m23()', 'z23()'))(MAIN));
  assert.deepEqual(named(result, false), [A]);
});

/** `file` alone goes to main, as `dev` committed it: a pull request of its own. */
const landsOnly = async (w, dev, file) => {
  await git(w.seed, 'fetch', '-q', dev.clone, 'HEAD');
  await git(w.seed, 'checkout', 'FETCH_HEAD', '--', file);
  await git(w.seed, 'commit', '-qm', `${file} of ${dev.name}`);
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
};
const onMain = async (w, file, how) => {
  writeFileSync(join(w.seed, file), how(w.read({ clone: w.seed }, file)));
  await git(w.seed, 'commit', '-qam', 'somebody');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
};
const silent = async (w, dev, ...changes) => {
  await git(dev.clone, 'fetch', '-q');
  const result = await w.restack(dev);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.deepEqual(result.undone, []);
  for (const [file, ...how] of changes) assert.equal(w.read(dev, file), all(...how)(MAIN));
};

test('a version that a teammate asked for and could not take says nothing of what he merged', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, V1);
  await w.adopt(bob, A, '--from', 'alice');
  await w.change(bob, A, all(BOB, swap('m10()', 'b10()')));
  await w.commit(bob);
  await w.change(alice, A, all(swap('m10()', 'a10()'), swap('m12()', 'm12()\na12()')));
  assert.notEqual((await bob.coop('adopt', A, '--from', 'alice')).code, 0);
  await w.change(alice, A, swap('a10()', 'm10()'));
  await w.commit(alice);
  await w.lands(bob, alice);
  await silent(w, alice, [A, V1, swap('m12()', 'm12()\na12()'), BOB, swap('m10()', 'b10()')]);
});

test('a version that a teammate took on another branch says nothing of the one he merged', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, V1);
  await w.adopt(bob, A, '--from', 'alice');
  await w.change(bob, A, BOB);
  await w.commit(bob);
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/second');
  await w.change(alice, A, ADDS);
  await w.adopt(bob, A, '--from', 'alice');
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === 'bob' && peer.branch === 'feat/second'), { what: 'the second branch' });
  await w.commit(bob);
  await git(bob.clone, 'checkout', '-q', 'feat/bob');
  await bob.who();
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === 'bob' && peer.branch === 'feat/bob'), { what: 'the first branch again' });
  await w.commit(alice);
  await w.lands(bob, alice);
  await silent(w, alice, [A, V1, ADDS, BOB]);
});

for (const who of ['the builder', 'the author']) {
  test(`one file of two is merged by ${who}, and somebody changes the other on main: nothing is said of the builder there`, async (t) => {
    const w = await world(t);
    const { alice, bob } = w;
    for (const file of [A, R]) await w.change(alice, file, V1);
    await w.commit(alice);
    await w.adopt(bob, '--all', '--from', 'alice');
    if (who === 'the builder') await w.change(bob, A, BOB);
    await w.change(bob, R, BOB);
    await w.commit(bob);
    await landsOnly(w, who === 'the builder' ? bob : alice, A);
    await onMain(w, R, swap('m23()', 'z23()'));
    await silent(w, alice, [A, V1, ...(who === 'the builder' ? [BOB] : [])], [R, V1, swap('m23()', 'z23()')]);
  });
}

for (const [what, ...commands] of [['a stash', ['stash', '-q'], ['stash', 'pop', '-q']], ['an unstage', ['add', '-A'], ['reset', '-q']]]) {
  test(`a teammate's only added line rewritten, his other file taken again, then ${what}: it merges`, async (t) => {
    const w = await world(t);
    const { alice, bob } = w;
    await w.change(alice, A, ADDS);
    await w.change(alice, R, V1);
    await w.adopt(bob, '--all', '--from', 'alice');
    await w.change(bob, A, swap('a10new()', 'b10new()'));
    await w.commit(bob);
    await w.change(alice, R, REWRITES);
    await w.adopt(bob, '--all', '--from', 'alice');
    await w.commit(bob);
    await w.change(bob, R, BOB);
    for (const command of commands) await git(bob.clone, ...command);
    await w.lands(alice, bob);
    const result = await w.restack(bob);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(w.read(bob, A), all(ADDS, swap('a10new()', 'b10new()'))(MAIN));
    assert.equal(w.read(bob, R), all(V1, REWRITES, BOB)(MAIN));
  });
}
