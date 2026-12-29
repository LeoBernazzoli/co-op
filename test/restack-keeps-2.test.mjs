// What `coop restack` keeps of each side when versions of a file were taken one after the other, undone by git, or taken
// back on purpose (#200, #212). Where it cannot know, it names the file: nothing goes without a word.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { lostInMerge, tookOut } from '../packages/daemon/src/stack.ts';
import { join } from 'node:path';
import { developer, git, run, waitFor } from './helpers.mjs';
import { A, ADDS, all, BOB, LATER, MAIN, N, R, REWRITES, squash, swap, text, V1, world } from './restack-keeps.mjs';
import { FLOW, TOKEN } from './three.mjs';

test('an earlier pull request of the same branch is on main: the commits after it stay on that branch, and who built on it is told what left', async (t) => {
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
    // From bob's side alice may have taken that line out in review (#263).
    assert.deepEqual(result.missing, dev === bob ? [{ path: A, user: 'alice' }] : []);
    assert.match(w.read(dev, A), dev === bob ? /a3\(\)(?![^]*a20\(\))/ : /a3\(\)[^]*a20\(\)/, dev.name);
    assert.equal(w.read(dev, N), text(['n1()', 'n2()']), dev.name);
  }
  assert.deepEqual(await w.own(bob), ['+// bob']);
});

for (const first of ['bob', 'alice']) {
  test(`built on the second of two commits, one line of it rewritten, and ${first}'s merged first: the rewritten line stays, and is named only if main never had it as it was (#480)`, async (t) => {
    const w = await world(t);
    const { alice, bob } = w;
    await w.change(alice, A, V1);
    await w.commit(alice);
    await w.change(alice, A, REWRITES);
    await w.commit(alice);
    await w.adopt(bob, '--all', '--from', 'alice');
    await w.change(bob, A, swap('a10w()', 'b10()'));
    if (first === 'alice') {
      await w.lands(alice, bob);
      assert.equal((await w.restack(bob)).status, 'done');
    }
    await w.lands(bob, alice);
    await w.change(alice, R, REWRITES);
    await w.commit(alice);
    const result = await w.restack(alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(w.read(alice, A), all(V1, REWRITES, swap('a10w()', 'b10()'))(MAIN));
    assert.deepEqual(result.undone, first === 'bob' ? [{ path: A, user: 'bob', kept: false, yours: true }] : []);
  });
}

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
  assert.match(refused.stderr, /src\/adds\.ts: 1 conflict\nNothing was changed\.\nIf all of alice's branch is on origin\/main, in another shape, first try coop restack --landed alice\.\norigin\/main does not have all that you took from alice in src\/adds\.ts\. If the rest is still to come, wait for it and run this again then\.\nThese are places/);
  assert.match((await bob.coop('restack', '--onto', 'origin/main')).stderr, /first try coop restack --onto origin\/main --landed alice\.\n/);
  assert.equal((await w.restack(bob, '--landed', 'alice')).status, 'done');
  assert.equal(w.read(bob, A), all(swap('m10()', 'limit(2500)'), LATER)(MAIN));
});

test('a renamed file is not called deleted, and what coop restack says of it, done to the letter, keeps the changes of both sides (#480)', async (t) => {
  const w = await world(t);
  const { alice, bob, seed } = w;
  const file = (name) => `src/${name}.ts`;
  const put = (dir, name, how) => writeFileSync(join(dir, file(name)), how(readFileSync(join(dir, file(name)), 'utf8')));
  const move = (dir, from, to) => git(dir, 'mv', file(from), file(to));
  const save = async (dir) => { await git(dir, 'add', '-A'); await git(dir, 'commit', '-qm', 'change'); };
  for (const name of ['here', 'there', 'both', 'gone', 'lost']) writeFileSync(join(seed, file(name)), MAIN.replaceAll('m', `${name}_`));
  await save(seed);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await w.change(alice, A, V1);
  await w.adopt(bob, A, '--from', 'alice');
  for (const [from, to] of [['here', 'here2'], ['both', 'bobs'], ['lost', 'lost2']]) await move(bob.clone, from, to);
  for (const name of ['here2', 'there', 'bobs', 'gone', 'lost2']) put(bob.clone, name, swap('_5()', '_5(bob)'));
  await w.lands(alice, bob);
  for (const [from, to] of [['there', 'there2'], ['both', 'mains']]) await move(seed, from, to);
  for (const [name, line] of [['here', 5], ['there2', 5], ['mains', 20]]) put(seed, name, swap(`_${line}()`, `_${line}(main)`));
  await git(seed, 'rm', '-q', file('gone'), file('lost'));
  await save(seed);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'fetch', '-q');
  const { stderr } = await bob.coop('restack');
  assert.doesNotMatch(stderr, /Your branch deleted/);
  assert.match(stderr, /\norigin\/main deleted src\/gone\.ts, src\/lost2\.ts, which you changed or renamed: delete src\/gone\.ts, src\/lost2\.ts, commit, run the same command again, and then make your change again where that code lives now\.\nIn the others /);
  assert.match(stderr, /: git diff HEAD\.\.\.origin\/main -- <file, under each of its names> shows their side\./);
  assert.match(await git(bob.clone, 'diff', 'HEAD...origin/main', '--', file('here2'), file('here')), /^\+here_5\(main\)/m);
  assert.match(stderr, /so that it leaves those lines alone \(and, if the file has another name there, takes that name\), commit, run the same command again, and then make your change again on the result\./);
  await git(bob.clone, 'rm', '-q', file('gone'), file('lost2'));
  for (const name of ['here2', 'there']) put(bob.clone, name, swap('_5(bob)', '_5()'));
  await move(bob.clone, 'bobs', 'mains');
  await save(bob.clone);
  assert.equal((await w.restack(bob)).status, 'done');
  for (const [name, change] of [['here2', /here_5\(main\)/], ['there2', /there_5\(main\)/], ['mains', /both_5\(bob\)[^]*both_20\(main\)/]]) assert.match(w.read(bob, file(name)), change);
});

test('a rebase after coop restack conflicts again, and not after the command that it gives for that (#480)', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  await w.change(alice, A, swap('m10()', 'limit(1000)'));
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, A, swap('limit(1000)', 'limit(max(1000))'));
  await w.lands(alice, bob);
  const { stdout } = await bob.coop('restack');
  await w.write(bob, R, REWRITES(MAIN));
  await git(bob.clone, 'commit', '-qam', 'found by the tests');
  const goesOn = async (text) => {
    writeFileSync(join(w.seed, N), text);
    await git(w.seed, 'add', '-A');
    await git(w.seed, 'commit', '-qm', 'main goes on');
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
    await git(bob.clone, 'fetch', '-q');
  };
  await goesOn('n1()\n');
  await assert.rejects(git(bob.clone, 'rebase', 'origin/main'), 'the merge is dropped');
  await git(bob.clone, 'rebase', '--abort');
  // What main brought since is not to be in that commit.
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  const [, command] = /\nIf you rebase .* first make your branch one commit, .*: (git reset --soft .* && git commit -m )<message>\.\n/.exec(stdout);
  assert.equal((await run('sh', ['-c', `${command}one`], { cwd: bob.clone })).code, 0);
  await goesOn('n1()\nn2()\n');
  await git(bob.clone, 'rebase', 'origin/main');
  assert.deepEqual([w.read(bob, A), w.read(bob, R), w.read(bob, N)], [swap('m10()', 'limit(max(1000))')(MAIN), REWRITES(MAIN), 'n1()\nn2()\n']);
});

test('work that another branch than main took in first: coop restack says to name that branch, and that works (#465)', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  const mine = (await git(bob.clone, 'branch', '--show-current')).trim();
  await w.change(alice, A, swap('m10()', 'limit(1000)'));
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, A, swap('limit(1000)', 'limit(max(1000))'));
  await w.commit(bob);
  await w.commit(alice);
  // As whoever collects the work of several worktrees does it, in a branch of this clone alone.
  await git(bob.clone, 'fetch', '-q', alice.clone, 'HEAD');
  await git(bob.clone, 'switch', '-q', '-c', 'parent', 'origin/main');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
  await git(bob.clone, 'switch', '-q', mine);
  const told = await bob.coop('restack');
  assert.equal(told.code, 1, told.stdout);
  assert.match(told.stderr, /already contains origin\/main .*\nIf the work it is built on comes by another branch than origin\/main, name that one: coop restack --onto <branch>\.\n/);
  assert.equal((await bob.coop('restack', '--onto', 'parent')).code, 0);
  await git(bob.clone, 'switch', '-q', 'parent');
  await git(bob.clone, 'merge', '-q', '--no-edit', mine);
  assert.match(w.read(bob, A), /limit\(max\(1000\)\)/);
});

test('in another worktree coop restack does not know what was taken, says where to run it, and there it merges (#460)', async (t) => {
  const w = await world(t);
  const { alice, bob } = w;
  const mine = (await git(bob.clone, 'branch', '--show-current')).trim();
  await w.change(alice, A, swap('m10()', 'limit(1000)'));
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.change(bob, A, swap('limit(1000)', 'limit(max(1000))'));
  await w.lands(alice, bob);
  const tree = developer('bob', join(w.world.dir, 'tree'), w.relay, TOKEN);
  await git(bob.clone, 'switch', '-q', '--detach');
  await git(bob.clone, 'worktree', 'add', '-q', tree.clone, mine);
  // In a worktree `stop()` finds no daemon.
  w.devs.tree = { ...tree, stop: () => waitFor(async () => /no daemon running/.test((await tree.coop('stop')).stdout), { what: 'the daemon to stop' }) };
  const told = await tree.coop('restack');
  assert.equal(told.code, 1, told.stdout);
  assert.match(told.stderr, /a plain git merge is what it needs, and git finds conflicts in \S+, to solve in that merge\. If coop adopt ran on it in another worktree, check it out there again and run coop restack there\.\n/);
  assert.match((await tree.coop('stack')).stdout, /^coop: as far as this checkout knows, .* is not built on a teammate's unmerged work/);
  await assert.rejects(git(tree.clone, 'merge', 'origin/main'), 'git alone conflicts');
  await git(tree.clone, 'merge', '--abort');
  await git(tree.clone, 'switch', '-q', '--detach');
  await git(bob.clone, 'switch', '-q', mine);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.match(w.read(bob, A), /limit\(max\(1000\)\)/);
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
