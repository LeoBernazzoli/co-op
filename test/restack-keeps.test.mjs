// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { droppedByBase, lostInMerge, snapshotHash, tookOut } from '../packages/daemon/src/stack.ts';
import { git, waitFor } from './helpers.mjs';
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
  assert.equal(by(['commit: b', 'new'], ['reset: moving to HEAD~1', 'old'], ['cherry-pick: c', 'old, later']), 'reset', 'the stash may have come back in between');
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

const MINE = all(BOB, LATER);
/** Main comes into this checkout, is seen there, and is given up again. */
const givesUp = {
  merge: async (dev, between = async () => {}) => {
    const before = (await git(dev.clone, 'rev-parse', 'HEAD')).trim();
    await git(dev.clone, 'merge', '-q', '--no-edit', 'origin/main');
    await dev.who();
    await between();
    await git(dev.clone, 'reset', '-q', '--hard', before);
    await dev.who();
  },
  rebase: async (dev, between = async () => {}) => {
    const before = (await git(dev.clone, 'rev-parse', 'HEAD')).trim();
    await git(dev.clone, 'rebase', '-q', 'origin/main');
    await dev.who();
    await between();
    await git(dev.clone, 'reset', '-q', '--hard', before);
    await dev.who();
  },
};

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
