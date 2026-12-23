// Building on a teammate's work with three developers (#13): a chain that lands from the bottom,
// taken to real merges into main. What must never happen is a clean merge that loses someone's lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LANDED, landedScore } from '../packages/daemon/src/stack.ts';
import { git, run } from './helpers.mjs';
import { ALICE, BOB, CAROL, FILES, FLOW, HELP, chain } from './three.mjs';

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
