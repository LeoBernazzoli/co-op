// A pushed branch that waits for its review, while its developer is on the next one (#314): what teammates see and hear
// of it, what those who built on it hear, whose branch counts, and when it leaves the board.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { developer, git, startRelay, waitFor } from './helpers.mjs';
import { FILES, FLOW, HELP, LIST, NEW, NOTE, said, setup, TOKEN } from './three.mjs';

const HERS = FILES[FLOW].replace('  save()\n', '  saveAll()\n');
/** What `dev` sees of the branches of `user`: the files each changes, the ones without any too. */
const branches = async (dev, user = 'alice') =>
  // One that has ended is there for a moment more, under the name of the present branch.
  Object.fromEntries((await dev.who()).peers.filter((peer) => peer.user === user && (peer.online || peer.lights.length)).sort((a, b) => a.lights.length - b.lights.length).map((peer) => [peer.branch, peer.lights.map((light) => light.path).sort()]));
const sorted = (seen) => Object.entries(seen).sort(([a], [b]) => (a < b ? -1 : 1));
/** The checkout of `dev` looks at what git did there, and `other` sees `wanted`. */
const shows = async (dev, other, wanted) => {
  let seen = {};
  const look = async () => {
    await dev.who();
    seen = await branches(other, dev.name);
    return JSON.stringify(sorted(seen)) === JSON.stringify(sorted(wanted));
  };
  await waitFor(look, { timeoutMs: 20_000, what: JSON.stringify(wanted) }).catch((error) => assert.deepEqual(seen, wanted, error.message));
};
const idOf = async (dev, branch) => (await dev.who()).peers.find((peer) => peer.branch === branch)?.clientId;
const reads = async (dev, session) => (await dev.hook('PreToolUse', { session, tool: 'Read', file: FLOW })).json?.hookSpecificOutput?.additionalContext ?? '';
const edits = async (dev, old_string, new_string) => (await dev.hook('PreToolUse', { tool: 'Edit', file: FLOW, toolInput: { old_string, new_string } })).json?.hookSpecificOutput;
const AWAY = /alice is on another branch now than the one your src\/flow\.ts is built on\. If that branch was merged: commit your work, git fetch, then coop restack\. If not, nothing changes for you/;
const status = async (dev) => (await dev.coop('status')).stdout;
/** Commits all of it and pushes the branch, as for a pull request. */
const push = async (dev, ...how) => {
  await git(dev.clone, 'add', '-A');
  await git(dev.clone, 'commit', '-qm', dev.name, ...how);
  await git(dev.clone, 'push', '-qf', 'origin', 'HEAD');
};
/** The pull request is merged as a squash, `changed` by the review. */
const squash = async ({ seed, devs }, branch, changed = () => {}) => {
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '--squash', `origin/${branch}`);
  changed();
  await git(seed, 'commit', '-qam', `${branch} (squashed)`);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of Object.values(devs)) await git(dev.clone, 'fetch', '-q', 'origin');
};

test('a pushed branch left for the next one is heard of, stopped for, shown and built on, until its squash is on main', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  // The change, the commit and the switch between two looks at the working tree.
  const { clientId } = await alice.who();
  writeFileSync(join(alice.clone, FLOW), HERS);
  await push(alice);
  await git(alice.clone, 'switch', '-qc', 'feat/next', 'origin/main');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/next': [] });
  assert.equal(await idOf(bob, 'feat/alice'), clientId, 'the branch keeps the id that those who built on it know');
  assert.match(await status(alice), /^left: {4}feat\/alice: your team sees it until it is on main/m);
  assert.match((await alice.coop('who')).stdout, /^alice, branch feat\/alice, online, left by this checkout: your team sees it until/m);

  assert.match(await reads(bob), /heads-up about src\/flow\.ts: alice \(branch feat\/alice, edited .*Their version: coop show src\/flow\.ts --from alice:feat\/alice/);
  const stop = await edits(bob, '  save()\n', '  saveMine()\n');
  assert.equal(stop?.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /1 conflict added\.[\s\S]*saveAll\(\)[\s\S]*coop adopt --all --from alice:feat\/alice[\s\S]*they are notified/);
  const show = async (...args) => (await bob.coop('show', ...args, '--from', 'alice:feat/alice')).stdout;
  assert.ok((await show(FLOW)).endsWith(HERS));
  assert.match(await show(`${FLOW}#flow`), /saveAll\(\)/);
  assert.match(await show(FLOW, '--diff'), /^-  save\(\)\n\+  saveAll\(\)$/m);
  assert.match((await bob.coop('show', HELP, '--from', 'alice:feat/alice')).stderr, /alice has no unmerged change to src\/help\.ts/);

  // To her own agent it is no news, and no teammate's.
  const own = (await alice.hook('UserPromptSubmit', { prompt: 'the next thing' })).stdout + (await reads(alice)) + JSON.stringify(await edits(alice, '  save()\n', '  saveNext()\n'));
  assert.doesNotMatch(own, /feat\/alice|heads-up|stop before/);
  assert.match((await alice.coop('adopt', '--all', '--from', 'alice:feat/alice')).stderr, /nobody called alice:feat\/alice is on the board/);
  // Except that somebody goes on over it, as he was told she would hear.
  assert.equal(await edits(bob, '  save()\n', '  saveMine()\n'), undefined);
  await waitFor(async () => /bob's agent was told your branch feat\/alice changes src\/flow\.ts and is editing it anyway/.test(await said(alice)), { what: 'the word that he goes on' });

  // Notes are for the person: by the name of the branch too, and her own does not come back to her there.
  await alice.coop('msg', 'send', '@all', 'a note of hers');
  await bob.coop('msg', 'send', 'alice:feat/alice', 'a note to the branch');
  await waitFor(async () => /a note to the branch/.test(await said(alice)), { what: "bob's note" });
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await shows(alice, bob, { 'feat/alice': [FLOW] });
  assert.doesNotMatch(await said(alice), /a note/);
  await git(alice.clone, 'switch', '-q', 'feat/next');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/next': [] });

  const adopted = await bob.coop('adopt', '--all', '--from', 'alice:feat/alice');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.equal(w.read(bob), HERS);
  await w.write(bob, NOTE, 'export const note = 2\n');
  await w.commit(bob);
  await squash(w, 'feat/alice');
  await shows(alice, bob, { 'feat/next': [] });
  await waitFor(async () => AWAY.test(await said(bob)), { what: 'that she is on another branch' });
  assert.doesNotMatch(await status(alice), /^left:/m);
  assert.equal((await w.restack(bob)).code, 0);
});

test('who built on a branch hears nothing false while its owner goes on, back, up and down, and hears of a review fix', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(alice.clone, ...args);
  await w.write(alice, NOTE, 'export const note = 2\n');
  // On main there is none: what he took is all that the two versions of it come from.
  await w.write(alice, NEW, FILES[LIST]);
  await w.commit(alice);
  await w.write(alice, FLOW, HERS);
  await w.commit(alice);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.write(bob, FLOW, HERS.replace('  load()\n', '  log()\n  load()\n'));
  await w.write(bob, NEW, FILES[LIST].replace('first', 'his'));
  await w.commit(bob);
  await said(bob);
  const { clientId } = await alice.who();
  let heard = '';
  const step = async (wanted) => {
    await shows(alice, bob, wanted);
    heard += (await reads(bob)) + (await reads(bob, 'another')) + (await said(bob));
  };
  const waiting = { 'feat/alice': [FLOW, NEW, NOTE] };
  const top = { 'feat/on-top': [FLOW, HELP, NEW, NOTE] };
  // One made from it before it is pushed goes on in its place, as if she had never left. Back on it, it is the one he built on.
  await g('switch', '-qc', 'feat/on-top');
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.commit(alice);
  await step(top);
  await g('push', '-q', 'origin', 'feat/on-top', 'feat/alice');
  await g('switch', '-q', 'main');
  await step({ ...top, main: [] });
  await g('switch', '-q', 'feat/alice');
  await step({ ...waiting, ...top });
  assert.equal(await idOf(bob, 'feat/alice'), clientId, 'back through main, the branch he built on has the id he knows');
  await g('switch', '-q', 'feat/on-top');
  await step({ ...waiting, ...top });
  await w.write(alice, NEW, FILES[LIST].replace('fifth', 'hers'));
  await push(alice);
  const merges = async (dev, whose) => assert.match((await dev.coop('merge-check')).stdout, new RegExp(`src/new\\.ts with ${whose}'s unmerged version: merges cleanly`));
  await merges(alice, 'bob');
  await merges(bob, 'alice:feat/on-top');
  await step({ ...waiting, ...top });
  await g('switch', '-qc', 'feat/next', 'origin/main');
  await g('branch', '-qD', 'feat/on-top');
  await step({ ...waiting, 'feat/next': [] });
  assert.match((await bob.coop('merge-check')).stdout, /src\/flow\.ts with alice:feat\/alice's unmerged version: merges cleanly/);
  assert.deepEqual((await bob.who()).mergeOrder, [{ name: 'alice:feat/alice' }, { name: 'bob' }]);
  // Merged into the next one, which has all of it then.
  await g('merge', '-q', 'feat/alice');
  await step({ ...waiting, 'feat/next': [FLOW, NEW, NOTE] });
  await g('reset', '-q', '--hard', 'origin/main');
  await step({ ...waiting, 'feat/next': [] });
  // An older commit of it, and its last one, on no branch.
  await g('checkout', '-q', 'feat/alice~1');
  await step({ ...waiting, [`detached@${(await g('rev-parse', 'HEAD')).slice(0, 7)}`]: [NEW, NOTE] });
  await g('checkout', '-q', 'feat/alice~0');
  await step({ ...waiting, [`detached@${(await g('rev-parse', 'HEAD')).slice(0, 7)}`]: [FLOW, NEW, NOTE] });
  assert.equal(await idOf(bob, 'feat/alice'), clientId);
  assert.doesNotMatch(heard, /include their work|not merge|no longer|another branch|after you built/);

  // The review.
  await g('switch', '-q', 'feat/alice');
  await w.write(alice, FLOW, HERS.replace('check()', 'checkAll()'));
  await waitFor(async () => /alice changed src\/flow\.ts after you built on it\. It still merges with yours/.test((heard += await said(bob))), { what: 'that her branch moved' });
  await push(alice);
  await g('switch', '-q', 'feat/next');
  await step({ ...waiting, 'feat/next': [] });
  assert.doesNotMatch(heard, /include their work|not merge|no longer|another branch/);
  assert.equal((await bob.coop('adopt', FLOW, '--from', 'alice:feat/alice')).code, 0);
  assert.match(w.read(bob), /log\(\)[\s\S]*checkAll\(\)[\s\S]*saveAll\(\)/);
  await w.commit(bob);
  await squash(w, 'feat/alice');
  assert.equal((await w.restack(bob)).code, 0);
});

test('of two branches one made from the other each is shown whole, and what is the same in both is told once, for the one that is merged first', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, FLOW, HERS);
  await push(alice);
  await shows(alice, bob, { 'feat/alice': [FLOW] });
  await git(alice.clone, 'switch', '-qc', 'feat/on-top');
  await w.write(alice, HELP, 'export const help = 2\n');
  await push(alice);
  await shows(alice, bob, { 'feat/on-top': [FLOW, HELP] });
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/on-top': [FLOW, HELP] });
  const heard = await reads(bob);
  assert.match(heard, /alice \(branch feat\/alice, .*--from alice:feat\/alice$/);
  assert.doesNotMatch(heard, /feat\/on-top/);
  writeFileSync(join(bob.clone, FLOW), FILES[FLOW].replace('  save()\n', '  saveMine()\n'));
  const told = [(await bob.hook('PostToolUse', { tool: 'Write', file: FLOW, toolInput: { content: w.read(bob) } })).stdout];
  await waitFor(async () => told.push(await said(bob)) && /would not merge with/.test(told.join('')), { what: 'the conflict' });
  assert.match(told.join(''), /would not merge with alice:feat\/alice's unmerged version/);
  assert.doesNotMatch(told.join(''), /alice:feat\/on-top/);
  // The review changes the lower one: now they are two versions, and he conflicts with both.
  await w.write(alice, FLOW, FILES[FLOW]);
  await waitFor(async () => told.push(await said(bob)) && /would not merge with alice:feat\/on-top's/.test(told.join('')), { what: 'the conflict with the upper one' });
  await waitFor(async () => told.push(await said(bob)) && /alice:feat\/alice no longer has unmerged changes to src\/flow\.ts/.test(told.join('')), { what: 'the end of the first' });
  await git(bob.clone, 'checkout', '-q', '.');
  await bob.who();
  const adopted = await bob.coop('adopt', '--all', '--from', 'alice:feat/on-top');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.deepEqual([w.read(bob), w.read(bob, HELP)], [HERS, 'export const help = 2\n'], 'all it changes, what the lower one has too');
});

test('what two branches of one person both moved is asked of each and said once, and a change in one of them to the file where it is now counts (#297)', async (t) => {
  const MOVED = 'src/lists.ts';
  const w = await setup(t, ['alice', 'bob'], { ...FILES, 'old/one.ts': 'export const one = 1\n', 'old/two.ts': 'export const two = 2\n' });
  const { alice, bob } = w;
  const g = (...args) => git(alice.clone, ...args);
  await g('mv', LIST, MOVED);
  await g('mv', 'old', 'new');
  writeFileSync(join(alice.clone, HELP), 'export const aid = 1\n');
  const uses = "import { note } from './note'\nexport const used = note\n";
  writeFileSync(join(alice.clone, 'src/used.ts'), uses);
  // Quiet for a while: only then does a teammate look at what her files take from his.
  process.env.GIT_COMMITTER_DATE = `@${Math.floor(Date.now() / 1000) - 300} +0000`;
  t.after(() => delete process.env.GIT_COMMITTER_DATE);
  await push(alice);
  const files = ['new/one.ts', 'new/two.ts', 'old/one.ts', 'old/two.ts', HELP, LIST, MOVED, 'src/used.ts'];
  await shows(alice, bob, { 'feat/alice': files });
  await g('switch', '-qc', 'feat/on-top');
  writeFileSync(join(alice.clone, HELP), 'export const aid = 2\n');
  await push(alice);
  writeFileSync(join(alice.clone, MOVED), FILES[LIST].replace('fifth', 'hers'));
  writeFileSync(join(alice.clone, 'src/used.ts'), `${uses}export const more = 1\n`);
  await push(alice);
  await shows(alice, bob, { 'feat/on-top': files });
  await g('switch', '-q', 'feat/alice');
  writeFileSync(join(alice.clone, FLOW), HERS);
  await push(alice);
  await shows(alice, bob, { 'feat/alice': [FLOW, ...files].sort(), 'feat/on-top': files });
  await g('switch', '-qc', 'feat/next', 'origin/main');
  await shows(alice, bob, { 'feat/alice': [FLOW, ...files].sort(), 'feat/on-top': files, 'feat/next': [] });
  await waitFor(async () => (await bob.who()).graph.indexed > 0, { what: 'the code graph' });
  writeFileSync(join(bob.clone, 'src/use.ts'), "import { help } from './help'\nexport const use = help\n");
  writeFileSync(join(bob.clone, 'old/three.ts'), 'export const three = 3\n');
  // git carries this one over to where the file is now, in both.
  const mine = FILES[LIST].replace('first', 'his');
  writeFileSync(join(bob.clone, LIST), mine);
  writeFileSync(join(bob.clone, NOTE), 'export const remark = 1\n');
  await waitFor(async () => (await bob.who()).own.length === 4, { what: 'his changes' });
  const { reason } = (await bob.hook('Stop')).json;
  assert.deepEqual([...reason.matchAll(/uses `(?:help|note)`|renamed the folder of your new old\/three\.ts|coop adopt --all --from [^`]*/g)].map(String), ['uses `help`', 'coop adopt --all --from alice:feat/alice', 'renamed the folder of your new old/three.ts', 'uses `note`', 'coop adopt --all --from alice:feat/alice']);
  // Of the two only the upper one changed that line, in the file under its new name.
  writeFileSync(join(bob.clone, LIST), mine.replace('fifth', 'his'));
  let heard = '';
  await waitFor(async () => /alice deleted src\/list\.ts, which you are changing.* coop adopt --all --from alice:feat\/on-top/.test((heard += await said(bob))), { what: 'the conflict with the upper one' });
  assert.equal(heard.match(/alice deleted/g).length, 1);
});

test('whether a branch has landed is asked of git without a trace in the repository, or a program of the developer (#314)', async (t) => {
  const w = await setup(t, ['alice', 'bob'], { ...FILES, '.gitattributes': '*.ts merge=own\n' });
  const { alice, bob, seed } = w;
  const ran = join(w.world.dir, 'ran');
  await git(alice.clone, 'config', 'merge.own.driver', `echo driver >> '${ran}'; false`);
  await w.write(alice, LIST, FILES[LIST].replace('fifth', 'hers'));
  await push(alice);
  // main changes the same file, so that git has to make a new one of the two.
  const change = (from, to) => writeFileSync(join(seed, LIST), readFileSync(join(seed, LIST), 'utf8').replace(from, to));
  change('first', 'one');
  await git(seed, 'commit', '-qam', 'main goes on');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const objects = () => git(alice.clone, 'count-objects', '-v');
  const before = await objects();
  await git(alice.clone, 'switch', '-qc', 'feat/next', 'origin/main');
  await shows(alice, bob, { 'feat/alice': [LIST], 'feat/next': [] });
  assert.equal(await objects(), before);
  assert.equal(existsSync(ran), false);
  // On main, which changed that file once more: it differs, and nothing in it is still to come.
  await squash(w, 'feat/alice', () => change('second', 'two'));
  await shows(alice, bob, { 'feat/next': [] });
});

test('of the branches left only those of this developer are shown, while they are pushed and have not landed', async (t) => {
  const w = await setup(t, ['alice', 'bob', 'carol']);
  const { alice, bob, carol, seed } = w;
  const g = (...args) => git(alice.clone, ...args);
  for (const dev of [alice, bob]) await git(dev.clone, 'config', 'user.email', `${dev.name}@example.invalid`);
  const leaves = async (wanted) => {
    await g('switch', '-q', 'main');
    await shows(alice, carol, { main: [], ...wanted });
  };
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.commit(alice);
  await w.write(alice, NOTE, 'export const note = 2\n');
  await w.commit(alice);
  await leaves({});
  // A colleague's branch she reviewed.
  await w.write(bob, FLOW, HERS);
  await push(bob);
  await g('fetch', '-q', 'origin');
  await g('switch', '-q', 'feat/bob');
  await shows(alice, carol, { 'feat/bob': [FLOW] });
  await leaves({});
  assert.match((await carol.coop('show', FLOW, '--from', 'alice')).stderr, /alice has no unmerged change to/);
  // One that takes in everybody's, though most of the commits are hers.
  await g('switch', '-qc', 'staging', 'origin/main');
  for (const branch of ['origin/feat/bob', 'feat/alice']) await g('merge', '-q', '--no-ff', '--no-edit', branch);
  await g('push', '-q', 'origin', 'staging');
  await shows(alice, carol, { staging: [FLOW, HELP, NOTE] });
  await leaves({});
  // A fix of hers on one that others made.
  await g('switch', '-qc', 'release', 'origin/feat/bob');
  await w.write(alice, HELP, 'export const help = 3\n');
  await push(alice);
  await shows(alice, carol, { release: [FLOW, HELP] });
  await leaves({});
  // Hers, with as many of his commits merged into it.
  await g('switch', '-qc', 'feat/joined', 'origin/main');
  await w.write(alice, HELP, 'export const help = 4\n');
  await w.commit(alice);
  await g('merge', '-q', '--no-ff', '--no-edit', 'origin/feat/bob');
  await g('push', '-q', 'origin', 'feat/joined');
  await shows(alice, carol, { 'feat/joined': [FLOW, HELP] });
  await leaves({});
  // Hers with a fix of his on it is shown, all of it.
  await g('switch', '-q', 'feat/alice');
  await w.write(alice, NOTE, 'export const note = 3\n');
  await push(alice, '--author', 'bob <bob@example.invalid>');
  await leaves({ 'feat/alice': [HELP, NOTE] });
  // Deleted on the server.
  await g('push', '-q', 'origin', ':feat/alice');
  await shows(alice, carol, { main: [] });
  // One built on bob's work has his lines in it.
  await g('switch', '-qc', 'feat/built');
  assert.equal((await alice.coop('adopt', '--all', '--from', 'bob')).code, 0);
  await push(alice);
  await leaves({});
  // Merged with a change by the review: main holds neither her line nor the one before it.
  await g('switch', '-qc', 'feat/tweaked');
  await w.write(alice, LIST, FILES[LIST].replace('  first,\n', '  firstOfAll,\n'));
  await w.write(alice, NOTE, 'export const note = 2\n');
  await push(alice);
  await leaves({ 'feat/tweaked': [LIST, NOTE] });
  await squash(w, 'feat/tweaked', () => writeFileSync(join(seed, LIST), FILES[LIST].replace('  first,\n', '  theFirst,\n')));
  await shows(alice, carol, { main: [] });
});

test('branches left come back with the daemon on the same board alone, and each leaves it when it is renamed, or taken up by another worktree', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await bob.coop('msg', 'send', 'alice', 'an old note');
  await waitFor(async () => /an old note/.test(await said(alice)), { what: "bob's note" });
  await w.write(alice, FLOW, HERS);
  await push(alice);
  // Left while nothing ran there.
  await alice.stop();
  await git(alice.clone, 'switch', '-qc', 'feat/two', 'origin/main');
  await alice.hook('SessionStart');
  await shows(alice, bob, { 'feat/alice': [FLOW], 'feat/two': [] });
  assert.doesNotMatch(await said(alice), /an old note/, 'under its new id the relay does not know that it was told');
  await w.write(alice, HELP, 'export const help = 2\n');
  await push(alice);
  await git(alice.clone, 'switch', '-q', 'main');
  const wanted = { 'feat/alice': [FLOW], 'feat/two': [HELP], main: [] };
  await shows(alice, bob, wanted);
  const ids = async () => Object.fromEntries((await bob.who()).peers.map((peer) => [peer.branch, peer.clientId]));
  const before = await ids();
  const stop = async () => {
    await alice.stop();
    await waitFor(async () => (await bob.who()).peers.every((peer) => !peer.online), { what: 'alice to be offline' });
  };
  await stop();
  // One that is back and has not spoken yet: the relay's word on it is without its commits.
  const id = before['feat/alice'];
  const greeting = JSON.stringify({ t: 'hello', v: 1, room: roomFor(await repoKey(alice.clone)), token: TOKEN, clientId: id, user: 'alice' });
  const socket = new WebSocket(w.relay.url);
  socket.onopen = () => socket.send(greeting);
  const back = async () => (await bob.who()).peers.find((peer) => peer.clientId === id && peer.online);
  assert.equal((await waitFor(back, { what: 'the relay to say that she is back' })).commits?.length, 1);
  socket.close();
  await waitFor(async () => !(await back()), { what: 'alice to be offline again' });
  // Another relay is told nothing of what this one was.
  const saved = readFileSync(join(alice.clone, '.git/coop/left.json'), 'utf8');
  const other = await startRelay(join(w.world.dir, 'seed'), TOKEN);
  t.after(() => other.stop());
  const [there, stranger] = [alice.clone, bob.clone].map((clone, i) => developer(['alice', 'bob'][i], clone, other, TOKEN, { COOP_SHARE_CODE: 'true' }));
  await bob.stop();
  for (const dev of [there, stranger]) await dev.hook('SessionStart');
  await shows(there, stranger, { main: [] });
  for (const dev of [there, stranger]) await dev.stop();
  writeFileSync(join(alice.clone, '.git/coop/left.json'), saved);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await shows(alice, bob, wanted);
  await waitFor(async () => (await bob.who()).peers.every((peer) => peer.online), { what: 'all of hers online again' });
  assert.deepEqual(await ids(), before);
  assert.ok((await bob.coop('show', FLOW, '--from', 'alice:feat/alice')).stdout.endsWith(HERS));
  assert.equal(new Set(Object.values(before)).size, 3);

  await git(alice.clone, 'worktree', 'add', '-q', join(w.world.dir, 'alice-2'), 'feat/two');
  await shows(alice, bob, { 'feat/alice': [FLOW], main: [] });
  await git(alice.clone, 'branch', '-m', 'feat/alice', 'feat/kept');
  await shows(alice, bob, { main: [] });
  assert.doesNotMatch(await status(alice), /^left:/m);
  assert.deepEqual((await bob.who()).peers.flatMap((peer) => [peer.branch, ...peer.lights, ...(peer.commits ?? [])]), ['main', 'main', 'main'], 'not even their names are left on the board');
});
