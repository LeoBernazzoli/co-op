// Building on a teammate's work with three developers (#13): what landed, deletions included, is neither undone nor tried again.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { carries } from '../packages/daemon/src/stack.ts';
import { git, run, waitFor } from './helpers.mjs';
import { ALICE, BOB, FILES, FLOW, HELP, LIST, NOTE, chain, said, setup } from './three.mjs';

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

/** All that an agent hears of an edit of FLOW: before it, once it is made, and when it finishes. */
async function edit(dev, from, to) {
  const at = join(dev.clone, FLOW);
  const call = { tool: 'Edit', file: FLOW, toolInput: { old_string: from, new_string: to } };
  const before = (await dev.hook('PreToolUse', call)).json?.hookSpecificOutput ?? {};
  if (before.permissionDecision === 'deny') return before.permissionDecisionReason;
  writeFileSync(at, readFileSync(at, 'utf8').replace(from, to));
  const after = (await dev.hook('PostToolUse', call)).json?.hookSpecificOutput ?? {};
  return [before.additionalContext, after.additionalContext, (await dev.hook('Stop')).json?.reason].filter(Boolean).join('\n');
}
const UNKNOWN = /whether src\/flow\.ts merges with alice's unmerged version is not known: alice's branch is on a newer main than this clone has, and your work on this file may be on it already\. Run `git fetch`/;
const CONFLICT = /(would|does) not merge|undo your change|coop adopt|deleted or moved/;

test('who has not fetched since their branch was merged is told to, not of a conflict with who built on it (#409)', async (t) => {
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
  await w.write(bob, FLOW, FILES[FLOW].replace('load()', 'load(tax)'));
  await w.write(bob, HELP, 'export const help = 2\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, FLOW, FILES[FLOW].replace('load()', 'load(tax, rate)'));
  for (const dev of [bob, alice]) await w.commit(dev);
  assert.doesNotMatch(await edit(bob, 'save()', 'save(1)'), /not merge|not known/, 'before it landed, alice has it from bob');
  await w.land(bob, [alice]);
  assert.equal((await w.restack(alice)).status, 'done');
  // All that bob did to this one is on main: that alice deletes it there is no conflict.
  await git(alice.clone, 'rm', '-q', HELP);
  await alice.who();
  await waitFor(async () => (await bob.who()).peers.some((p) => !p.builtOn && p.lights.length === 2), { what: "bob to see alice's branch after the restack" });

  const told = await edit(bob, 'save(1)', 'save(2)');
  assert.match(told, UNKNOWN);
  assert.doesNotMatch(told, CONFLICT);
  assert.match((await bob.coop('merge-check', FLOW)).stdout, /as far as this clone can tell: 1 conflict[^]*it may be no conflict: [^]*Run `git fetch`, then run this again/);

  // The trials that the edit set off are over by then: the answer is of the fetch alone.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await git(bob.clone, 'fetch', '-q', 'origin');
  await waitFor(async () => (await said(bob)).includes(`${FLOW} now merges cleanly with alice's unmerged version`), { what: 'the answer after the fetch' });
  assert.match((await bob.coop('merge-check', FLOW)).stdout, /merges cleanly/);
  assert.match(await edit(bob, 'load(tax)', 'load(tax, 0)'), /stop before editing[^]*would not merge/, 'a change to what alice changed since is one all the same');
});

test('a conflict with a teammate on a main that is not fetched yet is told in full after the fetch, and at once where no work here can be on that main (#409)', async (t) => {
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
  await w.write(alice, FLOW, FILES[FLOW].replace('load()', 'load(rate)'));
  await w.commit(alice);
  writeFileSync(join(w.seed, NOTE), 'export const note = 2\n');
  await git(w.seed, 'commit', '-qam', 'another file');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '-q', '-m', 'main', 'origin/main');
  await alice.who();
  assert.match(await edit(bob, 'load()', 'load(tax)'), /A trial merge says this edit, as written, would not merge/, 'nothing of his is committed');

  await w.write(bob, FLOW, FILES[FLOW].replace('save()', 'save(1)'));
  await w.commit(bob);
  await bob.who();
  const asked = await edit(bob, 'load()', 'load(tax, 1)');
  assert.match(asked, /As far as this clone can tell, this edit would not merge[^]*load\(rate\)[^]*alice's branch is on a newer main than this clone has[^]*Run `git fetch`, then make this edit again/);
  assert.doesNotMatch(asked, /coop adopt/);
  await git(bob.clone, 'fetch', '-q', 'origin');
  await bob.who();
  assert.match(await edit(bob, 'load()', 'load(tax, 1)'), /A trial merge says this edit, as written, would not merge[^]*coop adopt --all --from alice/);
  assert.doesNotMatch(await edit(bob, 'load()', 'load(tax, 1)'), /stop before/, 'sent again it goes through');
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
