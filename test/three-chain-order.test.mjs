// Building on a teammate's work with three developers (#13): a chain that lands or restacks in another order,
// taken to real merges into main. What must never happen is a clean merge that loses someone's lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { ALICE, CAROL, FLOW, HELP, chain } from './three.mjs';

test('a file taken from a branch that is on a newer main: what main brought it is not taken for the teammate’s', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  for (const dev of [bob, alice]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  // Carol's branch is still where main was before bob.
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  await w.commit(carol);
  assert.equal((await w.restack(carol)).status, 'waiting');
  assert.equal(w.read(carol), CAROL);
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await w.onMain(), CAROL);
});

test('a chain that lands top first: everyone below takes it in', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(carol);
  // Alice went on meanwhile, next to carol's line.
  const later = ALICE.replace('  closeStore(options)\n', '  closeStore(options)\n  log(options)\n');
  await w.write(alice, FLOW, later);
  await w.commit(alice);
  assert.equal((await w.restack(alice)).status, 'done');
  const both = CAROL.replace('  closeStore(options)\n', '  closeStore(options)\n  log(options)\n');
  assert.equal(w.read(alice), both);
  assert.deepEqual(Object.keys(await w.stack(alice)).includes('bob'), true, "bob's other file is not on main yet");
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  // Alice's branch had all of bob's in it: his has nothing left to bring, and takes nothing away.
  assert.equal(await git(bob.clone, 'diff', 'origin/main', 'HEAD'), '');
  assert.equal(await w.onMain(), both);
  assert.equal(await w.onMain(HELP), 'export const help = 2\n');
});

test('the middle branch restacks while a third is on it: its own lines stay, and what it gave is remembered', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  await waitFor(async () => JSON.parse((await alice.coop('stack', '--json')).stdout).builders.length === 1, { what: 'alice to know' });
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), ALICE, 'her version, given to carol, is not taken for landed because bob’s part is');
  assert.equal(JSON.parse((await alice.coop('stack', '--json')).stdout).builders[0]?.user, 'carol');
  assert.doesNotMatch((await alice.coop('merge-check', FLOW, '--from', 'carol')).stdout, /conflict/);
});
