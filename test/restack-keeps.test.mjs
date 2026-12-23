// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { lostInMerge, tookOut } from '../packages/daemon/src/stack.ts';
import { git } from './helpers.mjs';
import { FLOW, setup } from './three.mjs';

const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `m${from + i}()`);
const text = (list) => list.map((line) => `${line}\n`).join('');
const MAIN = text(lines(1, 24));
const swap = (from, to) => (file) => {
  assert.ok(file.includes(from), `${from} is there`);
  return file.replace(from, to);
};
const all = (...changes) => (file) => changes.reduce((now, change) => change(now), file);
const V1 = swap('m3()\nm4()\nm5()\nm6()', 'a3()\na4()\na5()\nm6()\na6x()');
const ADDS = swap('m10()\n', 'm10()\na10new()\n');
const REWRITES = swap('m10()\n', 'a10w()\n');
const BOB = swap('m15()', 'b15()');
const LATER = swap('m20()', 'b20()');
const [A, R, N] = ['src/adds.ts', 'src/rewrites.ts', 'src/new.ts'];

/** Files on main, and what each change makes of them for one developer. */
async function world(t) {
  const w = await setup(t);
  for (const file of [A, R]) writeFileSync(join(w.seed, file), MAIN);
  await git(w.seed, 'add', '-A');
  await git(w.seed, 'commit', '-qm', 'files');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [w.alice, w.bob, w.carol]) {
    await git(dev.clone, 'fetch', '-q');
    await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
    await git(dev.clone, 'branch', '-f', 'main', 'origin/main');
  }
  const change = async (dev, file, how, from = w.read(dev, file)) => w.write(dev, file, how(from));
  return { ...w, change, lands: async (dev, other) => { await w.commit(dev).catch(() => {}); await w.land(dev); await w.commit(other).catch(() => {}); } };
}
const named = (result, kept) => result.undone.filter((file) => file.kept === kept).map((file) => file.path).sort();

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
      assert.deepEqual(result.undone, []);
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

test('an earlier pull request of the same branch is on main: the commits after it are not taken out, on either side', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, V1);
  await w.commit(alice);
  await w.land(alice);
  await w.change(alice, A, swap('m20()\n', 'm20()\na20()\n'));
  await w.write(alice, N, text(['n1()', 'n2()']));
  await w.commit(alice);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, FLOW, (file) => `// bob\n${file}`);
  await w.commit(bob);
  for (const dev of [alice, bob]) {
    const result = await w.restack(dev);
    assert.equal(result.status, 'done', `${dev.name}: ${JSON.stringify(result)}`);
    assert.match(w.read(dev, A), /a3\(\)[^]*a20\(\)/, dev.name);
    assert.equal(w.read(dev, N), text(['n1()', 'n2()']), dev.name);
  }
  assert.deepEqual(await w.own(bob), ['+// bob']);
});

test('built on the second of two commits, one line of it rewritten, and merged first: the rewritten line stays', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, V1);
  await w.commit(alice);
  await w.change(alice, A, REWRITES);
  await w.commit(alice);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, A, swap('a10w()', 'b10()'));
  await w.lands(bob, alice);
  const result = await w.restack(alice);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(alice, A), all(V1, REWRITES, swap('a10w()', 'b10()'))(MAIN));
  assert.deepEqual(result.undone, [], 'an ordinary restack names nothing');
});

test('a merge that drops lines says so only when nothing shows that they were rewritten or built on', async () => {
  const fork = text(['one()', 'two()', 'three()', 'four()']);
  const first = text(['ONE()', 'two()', 'three()', 'four()']);
  const second = text(['ONE()', 'two()', 'three()', 'added()', 'four()']);
  const lost = (other, hunks) => lostInMerge(fork, first, second, second, other, other, async () => `--- a\n+++ b\n${hunks.map((hunk) => `@@ -1 +1 @@\n${hunk}\n`).join('')}`);
  assert.deepEqual(await lost(first, ['-added()']), ['added()']);
  assert.deepEqual(await lost(first.replace('four()', 'FOUR()'), ['-added()\n-four()\n+FOUR()']), ['added()'], 'the line next to it was rewritten, not this one');
  assert.deepEqual(await lost(second.replace('added()', 'added(more)'), ['-added()\n+added(more)']), []);
  assert.deepEqual(await lost(second, []), []);
});

test('a conflict in a file that may be on main in another shape names the command for it first', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, swap('m10()', 'limit(1000)'));
  await w.change(alice, R, V1);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, A, LATER);
  await w.change(alice, A, swap('limit(1000)', 'limit(2500)'));
  await w.lands(alice, bob);
  const refused = await bob.coop('restack');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /src\/adds\.ts: 1 conflict\nNothing was changed\.\nIf all of alice's branch is on origin\/main, in another shape, first try coop restack --landed alice\.\nThese are places/);
  assert.equal((await w.restack(bob, '--landed', 'alice')).status, 'done');
  assert.equal(w.read(bob, A), all(swap('m10()', 'limit(2500)'), LATER)(MAIN));
});

test('who rewrites all that a teammate added is built on it, also after a new branch or a reset', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.write(alice, N, 'n1()\n');
  await w.adopt(bob, N, '--from', 'alice');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/other');
  await w.write(bob, N, 'n1(more)\n');
  assert.deepEqual(await w.stack(bob), { alice: [N] });
  await w.change(alice, A, ADDS);
  await w.adopt(bob, A, '--from', 'alice');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/third');
  await w.change(bob, A, swap('a10new()', 'b10new()'));
  assert.deepEqual(Object.values(await w.stack(bob)).flat().sort(), [A, N]);
  await git(bob.clone, 'reset', '-q');
  await w.write(bob, N, 'n1(evenMore)\n');
  assert.deepEqual(await w.stack(bob), { alice: [A, N] });
});

test('a branch made again from main has nothing of what was committed on the old one: it comes with main', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, ADDS);
  await w.write(alice, N, 'n1()\n');
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);
  await git(bob.clone, 'checkout', '-q', '--detach');
  await git(bob.clone, 'branch', '-qD', 'feat/bob');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/bob', 'origin/main');
  await w.change(bob, A, LATER);
  await w.lands(alice, bob);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, A), all(ADDS, LATER)(MAIN));
  assert.equal(w.read(bob, N), 'n1()\n');
});

test('who took a version out: git, a reset that may have, or a commit without it', () => {
  const by = (...moves) => tookOut([{ what: '', text: 'old' }, ...moves.map(([what, text]) => ({ what, text }))], (text) => /new/.test(text))?.by ?? null;
  assert.equal(by(['commit: b', 'new'], ['commit (amend): b', 'old, later']), 'hand');
  assert.equal(by(['commit: b', 'new'], ['commit: c', 'old, later'], ['reset: moving to main', 'old']), 'hand', 'squashed');
  assert.equal(by(['commit: b', 'new'], ['checkout: moving from x to y', 'old'], ['checkout: moving from y to x', 'new']), null);
  assert.equal(by(['commit: b', 'new'], ['branch: Reset to origin/main', 'old'], ['checkout: moving from x to x', 'old']), 'git');
  assert.equal(by(['checkout: moving from x to y', 'older']), null, 'taken along');
  assert.equal(by(['reset: moving to HEAD', 'old'], ['commit: b', 'old, later']), 'reset');
  assert.equal(by(['commit: b', 'new'], ['reset: moving to HEAD~1', 'old'], ['cherry-pick: c', 'old, later']), 'git');
  assert.equal(by(['commit: b', 'old, later'], ['reset: moving to HEAD', 'old, later']), null, 'rewritten before it was committed');
  assert.equal(by(['commit: other files', 'old'], ['reset: moving to HEAD', 'old']), 'reset');
});

const squash = async (dev, how) => {
  if (how === 'amended') await git(dev.clone, 'commit', '-qa', '--amend', '--no-edit');
  if (how !== 'squashed') return;
  await git(dev.clone, 'commit', '-qam', 'decided');
  await git(dev.clone, 'reset', '-q', '--soft', 'origin/main');
  await git(dev.clone, 'commit', '-qm', 'all');
};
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
