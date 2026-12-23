// Building on a teammate's work with three developers (#13): a chain that lands from the bottom,
// taken to real merges into main. What must never happen is a clean merge that loses someone's lines.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LANDED, landedScore } from '../packages/daemon/src/stack.ts';
import { git, run } from './helpers.mjs';
import { ALICE, BOB, CAROL, FILES, FLOW, HELP, LIST, chain, setup } from './three.mjs';

test('a chain lands bottom to top: each restack takes in what landed and keeps what has not', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;

  // Alice's checkout gives what she changed, and not the file of bob's she only has.
  const kept = await carol.coop('adopt', HELP, '--from', 'alice');
  assert.match(kept.stderr, /alice has no unmerged change to src\/help\.ts/);
  const said = await w.adopt(carol, '--all', '--from', 'alice');
  assert.match(said, /^alice's branch is itself built on bob's unmerged work, which is merged before it\. 1 file of it is not in your tree: coop adopt --all --from bob$/m);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW] });
  const rest = await w.adopt(carol, '--all', '--from', 'bob');
  assert.match(rest, /not taken: src\/flow\.ts \(is here inside alice's version, which is built on theirs: take it from alice\)/);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW], bob: [HELP] });
  assert.match((await carol.coop('stack')).stdout, /built on alice's unmerged work[\s\S]*Their branch is merged first, after bob's\. [\s\S]*^feat\/carol is built on bob's unmerged work/m);

  await w.write(carol, FLOW, CAROL);
  assert.deepEqual(await w.own(carol), ['+  notify(options)']);
  assert.deepEqual(await w.own(alice), ['-  sortEverything(options)', '+  sortEverything(options, byDate)', '+  audit(options)']);
  // Bob's version is inside both others: none of the three conflicts with another, and no agent is told so.
  for (const dev of [alice, bob, carol]) assert.doesNotMatch((await dev.coop('merge-check', FLOW)).stdout, /conflict/, dev.name);

  // A ring, through any number of branches, is refused, and nothing is written.
  const ring = await bob.coop('adopt', FLOW, '--from', 'carol');
  assert.equal(ring.code, 1);
  assert.match(ring.stderr, /carol's branch is built on your unmerged work/);
  assert.equal(w.read(bob), BOB);

  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);

  // Carol first, while alice's is not there: 60% of the file is on main, alice's lines are not, and they stay.
  const early = await w.restack(carol);
  assert.equal(early.status, 'done', early.error);
  assert.deepEqual(early.files.map((f) => [f.path, f.user, f.landed]), [[FLOW, 'alice', false], [HELP, 'bob', true]]);
  assert.equal(w.read(carol), CAROL);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW] });
  assert.deepEqual(await w.own(carol), ['+  notify(options)']);

  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), ALICE);
  assert.deepEqual(await w.stack(alice), {});
  await w.land(alice);
  assert.equal(await w.onMain(), ALICE);

  assert.equal((await w.restack(carol)).status, 'done');
  assert.deepEqual(await w.stack(carol), {});
  await w.land(carol);
  assert.equal(await w.onMain(), CAROL);
  assert.equal(await w.onMain(HELP), 'export const help = 2\n');
});

test('a chain where only the lowest landed: what waits for the middle one is left alone', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  // The measure alone would take alice's version for landed, and merging against it would remove her lines.
  assert.ok(landedScore(FILES[FLOW], ALICE, BOB) >= LANDED);
  const head = await git(carol.clone, 'rev-parse', 'HEAD');
  const waiting = await w.restack(carol);
  assert.equal(waiting.status, 'waiting');
  assert.equal(await git(carol.clone, 'rev-parse', 'HEAD'), head);
  // Nor does a hand-made merge of main make co-op forget whose lines those are.
  await run('git', ['merge', '-X', 'ours', '--no-edit', 'origin/main'], { cwd: carol.clone });
  assert.equal(w.read(carol), CAROL);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW] });

  assert.equal((await w.restack(alice)).status, 'done');
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await w.onMain(), CAROL);
});

test('with every checkout stopped when the lowest lands, the one on top still knows what it waits for', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.adopt(carol, HELP, '--from', 'bob');
  await w.write(carol, FLOW, CAROL);
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  for (const dev of [bob, alice, carol]) await dev.stop();
  await w.land(bob);
  const result = await w.restack(carol);
  assert.equal(result.status, 'done', result.error);
  assert.deepEqual(result.files.map((file) => [file.path, file.landed]), [[FLOW, false], [HELP, true]]);
  assert.deepEqual(result.undone, []);
  assert.equal(w.read(carol), CAROL);
  assert.deepEqual(await w.own(carol), ['+  notify(options)']);
});

for (const how of ['merge', 'rebase']) {
  test(`main moves in a file that waits, and comes in by a plain git ${how}: what it brought is nobody's change here`, async (t) => {
    const w = await setup(t);
    const { alice, bob } = w;
    const theirs = FILES[LIST].replace('  first,\n', '  firstOfBob,\n');
    await w.write(bob, LIST, theirs);
    await w.adopt(alice, LIST, '--from', 'bob');
    await w.write(alice, LIST, theirs.replace('  firstOfBob,\n', '  firstOfBob,\n  alices,\n'));
    await w.commit(alice);
    writeFileSync(join(w.seed, LIST), FILES[LIST].replace('  fifth,\n', '  fifthOnMain,\n  sixthOnMain,\n'));
    await git(w.seed, 'commit', '-qam', 'main moves');
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q');
    await git(alice.clone, how, '-q', 'origin/main');
    assert.deepEqual(await w.own(alice), ['+  alices,']);
    await w.commit(bob);
    await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
    await w.land(bob);
    const result = await w.restack(alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(result.undone, []);
    assert.deepEqual(await w.own(alice), ['+  alices,']);
  });
}

test('the giver merges a moved main by hand, and the branch on top lands first', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const theirs = FILES[LIST].replace('  first,\n', '  firstOfBob,\n  bobs,\n');
  await w.write(bob, LIST, theirs);
  await w.commit(bob);
  await w.adopt(alice, LIST, '--from', 'bob');
  await w.write(alice, LIST, theirs.replace('  bobs,\n', '  bobsByAlice,\n'));
  await w.commit(alice);
  writeFileSync(join(w.seed, LIST), FILES[LIST].replace('  fifth,\n', '  fifthOnMain,\n'));
  await git(w.seed, 'commit', '-qam', 'main moves');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await w.land(alice);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, LIST), await w.onMain(LIST));
  assert.deepEqual(result.undone, []);
});
