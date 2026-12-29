// What `coop restack` keeps when a line was changed back on purpose (#200, #212): it never comes back without a word.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { A, ADDS, all, BOB, LATER, MAIN, R, REWRITES, squash, swap, V1, world } from './restack-keeps.mjs';

for (const how of ['amended', 'squashed', 'uncommitted']) {
  for (const first of ['bob', 'alice']) {
    test(`a line changed back on purpose, ${how}, never comes back without a word: ${first} lands first`, async (t) => {
      const w = await world(t);
      const { alice, bob } = w;
      for (const file of [A, R]) await w.change(alice, file, V1);
      await w.adopt(bob, '--all', '--from', 'alice');
      for (const file of [A, R]) await w.change(bob, file, BOB);
      await w.commit(bob);
      await w.change(alice, A, ADDS);
      await w.change(alice, R, REWRITES);
      await w.adopt(bob, '--all', '--from', 'alice');
      if (how !== 'uncommitted') await w.commit(bob);
      await w.change(bob, A, all(swap('a10new()\n', ''), LATER));
      await w.change(bob, R, all(swap('a10w()', 'm10()'), LATER));
      await squash(bob, how);
      for (const dev of [alice, bob]) await dev.who();
      const [one, other] = first === 'bob' ? [bob, alice] : [alice, bob];
      await w.lands(one, other);
      const result = await w.restack(other);
      assert.equal(result.status, 'done', JSON.stringify(result));
      assert.deepEqual([...new Set(result.undone.map((file) => file.path))].sort(), [A, R], JSON.stringify(result));
      assert.doesNotMatch(w.read(other, A), /a10new/);
      if (first === 'bob') assert.equal(w.read(other, R), all(V1, BOB, LATER)(MAIN));
    });
  }
}
