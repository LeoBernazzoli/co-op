// A branch whose pull request waits for a review, while its developer is on the next one (#314): what teammates see and
// hear of it, what becomes of a branch built on it, and when it leaves the board.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { FILES, FLOW, HELP, LIST, NOTE, said, setup } from './three.mjs';

const HERS = FILES[FLOW].replace('  save()\n', '  saveAll()\n');
/** What `dev` sees of the branches of `user`: the files each changes, the ones without any too. */
const branches = async (dev, user = 'alice') =>
  Object.fromEntries((await dev.who()).peers.filter((peer) => peer.user === user && (peer.online || peer.lights.length)).map((peer) => [peer.branch, peer.lights.map((light) => light.path).sort()]));
/** The checkout of `dev` looks at what git did there, and `other` sees `wanted`. */
const shows = async (dev, other, wanted) => {
  let seen;
  await waitFor(async () => (await dev.who()) && JSON.stringify(Object.entries((seen = await branches(other, dev.name))).sort()) === JSON.stringify(Object.entries(wanted).sort()), { timeoutMs: 20_000, what: JSON.stringify(wanted) }).catch((error) =>
    assert.deepEqual(seen, wanted, error.message),
  );
};
const reads = async (dev, session) => (await dev.hook('PreToolUse', { session, tool: 'Read', file: FLOW })).json?.hookSpecificOutput?.additionalContext ?? '';
const status = async (dev) => (await dev.coop('status')).stdout;
/** Bob takes from the branch she left. */
const builds = async ({ alice, bob }, what) => {
  const { code, stderr } = await bob.coop('adopt', what, '--from', 'alice:feat/alice');
  assert.equal(code, 0, stderr);
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.builtOn?.branch === 'feat/alice'), { what: 'alice to know' });
};
/** Its pull request is merged, as a squash. */
const squash = async ({ seed, alice, bob }, branch) => {
  await git(alice.clone, 'push', '-q', '-f', 'origin', branch);
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '--squash', `origin/${branch}`);
  await git(seed, 'commit', '-qm', `${branch} (squashed)`);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q', 'origin');
};

test('a branch left for the next one is heard of, stopped for, shown and built on, until its squash is on main', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, FLOW, FILES[FLOW].replace('save', 'saveSome'));
  // The last change, the commit and the switch between two looks at the working tree.
  const { clientId } = await alice.who();
  writeFileSync(join(alice.clone, FLOW), HERS);
  await w.commit(alice);
  await git(alice.clone, 'switch', '-qc', 'feat/next', 'origin/main');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/next': [] });
  assert.equal(w.read(alice), FILES[FLOW]);
  assert.equal((await bob.who()).peers.find((peer) => peer.branch === 'feat/alice').clientId, clientId, 'the branch keeps the id that those who built on it know');
  assert.match(await status(alice), /^left: {4}feat\/alice: your team sees it until it is on main/m);
  assert.match((await alice.coop('who')).stdout, /^alice, branch feat\/alice, online, shares code, left by this checkout: your team sees it until/m);

  assert.match(await reads(bob), /heads-up about src\/flow\.ts: alice \(branch feat\/alice, edited .*Their version: coop show src\/flow\.ts --from alice:feat\/alice/);
  const stop = await bob.hook('PreToolUse', { tool: 'Edit', file: FLOW, toolInput: { old_string: '  save()\n', new_string: '  saveMine()\n' } });
  assert.equal(stop.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(stop.json.hookSpecificOutput.permissionDecisionReason, /1 conflict added\.[\s\S]*saveAll\(\)[\s\S]*coop adopt --all --from alice:feat\/alice/);
  const show = async (...args) => (await bob.coop('show', ...args, '--from', 'alice:feat/alice')).stdout;
  assert.ok((await show(FLOW)).endsWith(HERS));
  assert.match(await show(`${FLOW}#flow`), /saveAll\(\)/);
  assert.match(await show(FLOW, '--diff'), /^-  save\(\)\n\+  saveAll\(\)$/m);
  assert.match((await bob.coop('show', HELP, '--from', 'alice:feat/alice')).stderr, /alice has no unmerged change to src\/help\.ts/);

  // Her own agent hears of it as of another branch, and that it is this checkout's. It is no teammate.
  assert.match(await reads(alice), /alice \(branch feat\/alice, which this checkout left unmerged, edited/);
  assert.doesNotMatch((await alice.hook('UserPromptSubmit', { prompt: 'the next thing' })).stdout, /feat\/alice/);

  await builds(w, '--all');
  assert.equal(w.read(bob), HERS);
  await w.write(bob, NOTE, 'export const note = 2\n');
  await w.commit(bob);
  await squash(w, 'feat/alice');
  await shows(alice, bob, { 'feat/alice': [], 'feat/next': [] });
  await waitFor(async () => /alice no longer has unmerged changes to src\/flow\.ts, which your branch is built on/.test(await said(bob)), { what: 'that it landed' });
  assert.doesNotMatch(await status(alice), /^left:/m);
  assert.equal((await w.restack(bob)).code, 0);
});

test('who built on a branch hears of that one alone when its owner goes on, and still takes and merges it', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, FLOW, HERS);
  await w.adopt(bob, FLOW, '--from', 'alice');
  await w.write(bob, FLOW, HERS.replace('  load()\n', '  log()\n  load()\n'));
  for (const dev of [alice, bob]) await w.commit(dev);
  await said(alice);
  await said(bob);
  const { clientId } = await alice.who();
  await git(alice.clone, 'switch', '-qc', 'feat/next', 'origin/main');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/next': [] });
  assert.notEqual((await alice.who()).clientId, clientId);
  let heard = (await reads(bob)) + (await reads(bob, 'another'));
  assert.match((await bob.coop('merge-check')).stdout, /src\/flow\.ts with alice:feat\/alice's unmerged version: merges cleanly/);
  assert.deepEqual((await bob.who()).mergeOrder, [{ name: 'alice:feat/alice' }, { name: 'bob' }]);

  // A review: she goes back, changes the line above her first change, and leaves again.
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  assert.equal((await alice.who()).clientId, clientId, 'on it again, the checkout speaks for it');
  await w.write(alice, FLOW, HERS.replace('check()', 'checkAll()'));
  await w.commit(alice);
  await git(alice.clone, 'switch', '-q', 'feat/next');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/next': [] });
  await waitFor(async () => /alice changed src\/flow\.ts after you built on it\. It still merges with yours/.test((heard += await said(bob))), { what: 'that her branch moved' });
  heard += (await reads(bob)) + (await reads(bob, 'another')) + (await said(bob));
  assert.doesNotMatch(heard, /not include|would not merge|no longer|another branch/);
  await builds(w, FLOW);
  assert.match(w.read(bob), /log\(\)[\s\S]*checkAll\(\)/);
  await w.commit(bob);

  await squash(w, 'feat/alice');
  assert.equal((await w.restack(bob)).code, 0);
  assert.match(await git(bob.clone, 'show', `HEAD:${FLOW}`), /log\(\)[\s\S]*checkAll\(\)[\s\S]*saveAll\(\)/);
});

test('a branch made from another shows the work of both once, and so do several that wait', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, FLOW, HERS);
  await w.commit(alice);
  const { clientId } = await alice.who();
  await git(alice.clone, 'switch', '-qc', 'feat/on-top');
  await shows(alice, bob, { 'feat/on-top': [FLOW] });
  assert.equal((await alice.who()).clientId, clientId, 'it has all of the first: the place on the board goes on with it');
  await w.write(alice, NOTE, 'export const note = 2\n');
  await w.commit(alice);
  await git(alice.clone, 'switch', '-q', 'main');
  await shows(alice, bob, { 'feat/on-top': [FLOW, NOTE], main: [] });
  // On the lower one, only what it does not have is another branch's.
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await shows(alice, bob, { 'feat/on-top': [NOTE], 'feat/alice': [FLOW] });
  await git(alice.clone, 'switch', '-q', 'main');
  await shows(alice, bob, { 'feat/on-top': [NOTE], 'feat/alice': [FLOW], main: [] });
  await git(alice.clone, 'checkout', '-q', '--detach');
  await shows(alice, bob, { 'feat/on-top': [NOTE], 'feat/alice': [FLOW], [`detached@${(await git(alice.clone, 'rev-parse', 'HEAD')).slice(0, 7)}`]: [] });
  // From main to one made of the first: again its place, not a second one beside it.
  await git(alice.clone, 'branch', '-q', '-D', 'feat/on-top');
  await git(alice.clone, 'switch', '-qc', 'feat/again', 'feat/alice');
  await shows(alice, bob, { 'feat/again': [FLOW] });
});

test('the branches left come back with the daemon, the latest five, and each leaves the board when it is renamed, deleted or in another worktree', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await bob.coop('msg', 'send', 'alice', 'an old note');
  await waitFor(async () => /an old note/.test(await said(alice)), { what: "bob's note" });
  await w.write(alice, FLOW, HERS);
  await w.commit(alice);
  // Left while nothing ran there.
  await alice.stop();
  await git(alice.clone, 'switch', '-qc', 'feat/two', 'origin/main');
  await alice.hook('SessionStart');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/two': [] });
  assert.doesNotMatch(await said(alice), /an old note/, 'under its new id the relay does not know that it was told');
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.commit(alice);
  await git(alice.clone, 'switch', '-q', 'main');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/two': [HELP], main: [] });
  const ids = async () => Object.fromEntries((await bob.who()).peers.map((peer) => [peer.branch, peer.clientId]));
  const before = await ids();
  await alice.stop();
  await waitFor(async () => (await bob.who()).peers.every((peer) => !peer.online), { what: 'alice to be offline' });
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()) && (await bob.who()).peers.every((peer) => peer.online), { what: 'all of hers online again' });
  assert.deepEqual(await ids(), before);
  assert.ok((await bob.coop('show', FLOW, '--from', 'alice:feat/alice')).stdout.endsWith(HERS));

  await git(alice.clone, 'worktree', 'add', '-q', join(w.world.dir, 'alice-2'), 'feat/two');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/two': [], main: [] });
  await git(alice.clone, 'branch', '-m', 'feat/alice', 'feat/kept');
  await waitFor(async () => (await alice.who()) && !(await branches(bob))['feat/alice']?.length, { what: 'the renamed one to be off the board' });
  assert.doesNotMatch(await status(alice), /^left:/m);

  // With nothing committed there is nothing to show, and what is not committed goes along.
  await w.write(alice, LIST, 'export const list = []\n');
  await git(alice.clone, 'switch', '-qc', 'feat/0');
  await waitFor(async () => (await alice.who()) && (await branches(bob))['feat/0']?.length === 1, { what: 'the change that came along' });
  assert.equal((await branches(bob)).main, undefined);
  for (let i = 1; i <= 6; i++) {
    await w.commit(alice);
    await git(alice.clone, 'switch', '-qc', `feat/${i}`, 'origin/main');
    await w.write(alice, LIST, `export const list = [${i}]\n`);
    await waitFor(async () => (await alice.who()) && (await branches(bob))[`feat/${i}`]?.length === 1, { what: `feat/${i}` });
  }
  const shown = Object.entries(await branches(bob)).filter(([, files]) => files.length);
  assert.deepEqual(shown.map(([name]) => name).sort(), ['feat/1', 'feat/2', 'feat/3', 'feat/4', 'feat/5', 'feat/6']);
  assert.equal(readFileSync(join(alice.clone, '.git/coop/left.json'), 'utf8').includes('feat/0'), false);
});
