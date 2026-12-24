// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
// In five files, so that CI can run them on different machines: a new test goes into the shortest.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from './helpers.mjs';
import { A, ADDS, all, BOB, LATER, named, R, REWRITES, swap, V1, world } from './restack-keeps.mjs';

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
