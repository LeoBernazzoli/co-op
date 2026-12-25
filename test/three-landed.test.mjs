// Building on a teammate's work with three developers (#13): what landed, deletions included, is neither undone nor tried again.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { carries } from '../packages/daemon/src/stack.ts';
import { git, run, waitFor } from './helpers.mjs';
import { ALICE, BOB, FILES, FLOW, LIST, NOTE, chain, setup } from './three.mjs';

test('a deletion in the middle of a chain is not undone by the branch on top', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, 'src/extra.ts', 'export const extra = true\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  await git(alice.clone, 'rm', '-qf', '--ignore-unmatch', 'src/extra.ts');
  await run('rm', ['-f', join(alice.clone, 'src/extra.ts')]);
  await w.write(alice, NOTE, 'export const note = 2\n');
  await waitFor(async () => (await carol.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === 'src/extra.ts')), { what: "alice's deletion" });
  await w.adopt(carol, '--all', '--from', 'alice');
  const again = await carol.coop('adopt', 'src/extra.ts', '--from', 'bob');
  assert.match(again.stderr, /is here inside alice's version/);
  assert.equal(existsSync(join(carol.clone, 'src/extra.ts')), false);
  await w.write(carol, LIST, FILES[LIST].replace('  third,\n', '  third,\n  carols,\n'));
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await git(w.seed, 'ls-tree', '--name-only', 'HEAD', 'src/extra.ts'), '');
  assert.equal(await w.onMain(NOTE), 'export const note = 2\n');
});

/** What an agent that finishes, reads or asks is told about FLOW: nothing of a version that is in its branch. */
async function assertQuiet(dev, from) {
  assert.match((await dev.coop('merge-check', FLOW, '--from', from)).stdout, /merges/);
  assert.equal((await dev.hook('Stop')).stdout, '', `${dev.name} is not held`);
  assert.doesNotMatch((await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).stdout, /not merge|conflict/);
}

test('a version that landed is not tried again after a restack, though its owner has not fetched; their newer changes are (#105)', async (t) => {
  const w = await chain(t);
  const { alice, bob } = w;
  for (const dev of [bob, alice]) await w.commit(dev);
  await w.land(bob, []);
  // Main moves on in the same file.
  const TOP = '// flow, for everyone\n';
  writeFileSync(join(w.seed, FLOW), TOP + BOB);
  await git(w.seed, 'commit', '-qam', 'a comment');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), TOP + ALICE);

  // Bob's checkout has not looked at itself since he committed: his commit counts all the same.
  await waitFor(async () => (await bob.coop('show', FLOW, '--from', 'alice')).stdout.includes(TOP), { what: "bob to see alice's restacked version" });
  const told = await bob.hook('PostToolUse', { tool: 'Write', file: FLOW, toolInput: { content: BOB } });
  assert.doesNotMatch(told.stdout, /not merge/);

  await assertQuiet(alice, 'bob');
  const read = await alice.hook('PreToolUse', { session: 'later', tool: 'Read', file: FLOW });
  assert.doesNotMatch(read.stdout, /not include their work/);
  await w.write(alice, FLOW, `${TOP + ALICE}// alice's\n`);
  await assertQuiet(alice, 'bob');
  // Bob's checkout knows neither that main nor that alice's branch is no longer built on his.
  await assertQuiet(bob, 'alice');

  // Bob goes on, without fetching: elsewhere in the file, then on the line alice changed.
  const shown = async (text) => waitFor(async () => (await alice.coop('show', FLOW, '--from', 'bob')).stdout.includes(text), { what: `alice to see ${text}` });
  await w.write(bob, FLOW, BOB.replace('openStore(options)', 'openStore(options, now)'));
  await shown('options, now');
  await assertQuiet(alice, 'bob');
  await w.write(bob, FLOW, BOB.replace('sortEverything(options)', 'sortEverything(options, byName)'));
  await shown('byName');
  await waitFor(async () => /1 conflict/.test((await alice.coop('merge-check', FLOW)).stdout), { what: 'the new conflict' });
  assert.match((await alice.hook('Stop')).stdout, /flow\.ts/);
});

test('a branch that landed without ever being shared is not tried against one that has main in it, on either side (#105)', async (t) => {
  const w = await setup(t);
  const { bob, carol } = w;
  await w.write(bob, FLOW, BOB);
  await w.commit(bob);
  await w.land(bob, [carol]);
  await git(carol.clone, 'merge', '-q', 'origin/main');
  await w.write(carol, FLOW, ALICE);
  await assertQuiet(carol, 'bob');
  await assertQuiet(bob, 'carol');
});

test('what a commit made of a file is in a version only when the lines it added are', () => {
  assert.equal(carries(FILES[FLOW], BOB, ALICE), true);
  assert.equal(carries(FILES[FLOW], BOB, FILES[FLOW]), false);
  // Two rewrites of the same lines: both removed them, and neither has the other's.
  assert.equal(carries('one\ntwo\nthree\n', 'one\n', 'one\nmine\n'), false);
  assert.equal(carries('one\ntwo\nthree\nfour\n', 'one\nnew\n', 'one\nmine\n'), false);
  assert.equal(carries(null, BOB, ALICE), true);
  assert.equal(carries(BOB, null, null), true);
  assert.equal(carries(BOB, null, ALICE), false);
});
