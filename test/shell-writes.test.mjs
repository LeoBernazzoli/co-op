// What an agent writes with a shell command is known only afterwards: the answer to that very call says what does not merge (#910).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, removeTree, run, waitFor } from './helpers.mjs';
import { FILES, FLOW, HELP, LIST, NOTE, said, setup } from './three.mjs';

const NEW = 'src/new.ts';
const third = (name) => FILES[LIST].replace('third', `thirdOf${name}`);

test('a file that a shell command wrote, added or deleted is tried before that very call is answered, and one that merges is not mentioned', async (t) => {
  const { alice, bob, write } = await setup(t, ['alice', 'bob']);
  const put = (file, content) => writeFileSync(join(alice.clone, file), content);
  await write(bob, LIST, third('Bob'));
  await write(bob, NOTE, 'export const note = 2\n');
  await write(bob, NEW, 'export const his = 1\n');
  await said(alice);

  put(LIST, FILES[LIST].replace('first', 'firstOfAlice'));
  assert.equal(await said(alice), '', 'it merges');
  put(LIST, third('Alice'));
  // As `cp -p` and `tar` leave it.
  utimesSync(join(alice.clone, LIST), 1e9, 1e9);
  const told = await said(alice);
  assert.match(told, /^coop: src\/list\.ts as you have it now would not merge with bob's unmerged version/);
  assert.match(told, /coop adopt --all --from bob/);
  assert.equal(await said(alice), '', 'once');

  put(NEW, 'export const hers = 1\n');
  assert.match(await said(alice), /src\/new\.ts as you have it now would not merge with bob's/);
  rmSync(join(alice.clone, NOTE));
  assert.match(await said(alice), /you deleted src\/note\.ts, which bob is changing/);
  await git(alice.clone, 'checkout', '--', LIST, NOTE);
  rmSync(join(alice.clone, NEW));
  assert.doesNotMatch(await said(alice), /would not merge|you deleted/);
});

test('a command that wrote nothing teammates changed is answered while git says nothing', { skip: process.platform === 'win32' && 'its git stands in as a shell script', timeout: 90_000 }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coop-test-'));
  const hold = join(bin, 'hold');
  t.after(() => removeTree(bin));
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nwhile [ -e '${hold}' ]; do sleep 0.05; done\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  // A call that waited for this git would come back long after the test has ended.
  const { alice, bob, write } = await setup(t, ['alice', 'bob'], FILES, { alice: { COOP_TRIAL_WAIT_MS: '200000', PATH: `${bin}:${process.env.PATH}` } });
  await write(bob, LIST, third('Bob'));
  await write(alice, LIST, FILES[LIST].replace('first', 'firstOfAlice'));
  writeFileSync(hold, '');
  try {
    assert.equal(await said(alice), '');
    writeFileSync(join(alice.clone, FLOW), 'export const flow = 2\n');
    writeFileSync(join(alice.clone, 'src/other.ts'), 'export const other = 1\n');
    assert.equal(await said(alice), '');
    writeFileSync(join(alice.clone, LIST), third('Alice'));
    const call = said(alice);
    rmSync(hold);
    assert.match(await call, /src\/list\.ts as you have it now would not merge with bob's/);
  } finally {
    rmSync(hold, { force: true });
  }
});

test('when both write the same lines at once, one is told to go on and the other to build on it', async (t) => {
  const { alice, bob } = await setup(t, ['alice', 'bob']);
  for (const dev of [alice, bob]) writeFileSync(join(dev.clone, LIST), third(dev.name));
  const heard = { alice: '', bob: '' };
  const hear = async (dev) => (heard[dev.name] += await said(dev)).includes('would not merge');
  await Promise.all([alice, bob].map((dev) => waitFor(() => hear(dev), { what: `${dev.name} to hear of it` })));
  const goesOn = [alice, bob].filter(({ name }) => heard[name].includes('You are both at work now'));
  assert.equal(goesOn.length, 1, JSON.stringify(heard));
  const [first, second] = goesOn[0] === alice ? [alice, bob] : [bob, alice];
  assert.match(heard[first.name], new RegExp(`that is for ${second.name} to do: leave your change as it is and go on\\.`));
  assert.match(heard[second.name], new RegExp(`build on their version: undo your change to those lines, run \`coop adopt --all --from ${first.name}\``));

  // Nobody is at work there any more: a session that hears of it now is the one to do it.
  utimesSync(join(second.clone, LIST), 1e9, 1e9);
  await second.who();
  await waitFor(async () => (await first.who()).peers[0]?.lights.every((light) => light.touchedAt < Date.now() - 60_000), { what: 'the older date' });
  const later = (await first.hook('PostToolUse', { tool: 'Bash', session: 'later' })).stdout;
  assert.match(later, /build on their version: undo your change/);
  assert.doesNotMatch(later, /both at work/);
});

const GO_ON = /leave your change as it is and go on/;
const buildOn = ({ name }) => new RegExp(`build on their version: undo your change to those lines, run \`coop adopt --all --from ${name}\``);

test('the one told to go on is not sent to build on the other at its next edit, and is at the end of its turn, if it still conflicts', async (t) => {
  const { alice, bob, write } = await setup(t, ['alice', 'bob']);
  await write(bob, LIST, third(bob.name));
  writeFileSync(join(alice.clone, LIST), third(alice.name));
  assert.match(await said(alice), GO_ON);

  await write(bob, NOTE, 'export const note = 2\n');
  const edit = () => alice.hook('PreToolUse', { tool: 'Edit', file: NOTE, toolInput: { old_string: 'note = 1', new_string: 'note = 3' } });
  const { permissionDecision, permissionDecisionReason } = (await edit()).json.hookSpecificOutput;
  assert.equal(permissionDecision, 'deny');
  assert.match(permissionDecisionReason, /note = 2[\s\S]*their version is not one to build on here\. If your task needs it, go on with it/);
  assert.doesNotMatch(permissionDecisionReason, /coop adopt/);
  assert.notEqual((await edit()).json?.hookSpecificOutput?.permissionDecision, 'deny');

  const end = (await alice.hook('Stop')).json?.reason ?? '';
  assert.match(end, buildOn(bob));
  assert.doesNotMatch(end, GO_ON);
  assert.equal((await alice.hook('Stop')).json, null, 'once');
});

test('of three who wrote the same lines, nobody is told both to undo that change and to leave it', async (t) => {
  const { alice, bob, carol } = await setup(t);
  for (const dev of [alice, bob, carol]) writeFileSync(join(dev.clone, LIST), third(dev.name));
  for (const dev of [alice, bob, carol]) await dev.who();
  // As a session that comes later hears it: all at once.
  const hear = async (dev) => {
    let heard = '';
    await waitFor(async () => (heard += await said(dev)).split('would not merge').length === 3, { what: `${dev.name} to hear of both` });
    return (await dev.hook('PostToolUse', { tool: 'Bash', session: 'later' })).stdout;
  };
  const heard = await hear(bob);
  assert.match(heard, /would not merge with carol's/);
  assert.match(heard, buildOn(alice));
  assert.doesNotMatch(heard, GO_ON);
  assert.match(await hear(alice), GO_ON);
});

test('nobody is told to leave it to a teammate whose copy of the file is from a third', async (t) => {
  const { alice, bob, carol, write, adopt } = await setup(t);
  await write(carol, LIST, FILES[LIST].replace('fifth', 'fifthOfCarol'));
  await adopt(bob, '--all', '--from', carol.name);
  await write(bob, LIST, third(bob.name).replace('fifth', 'fifthOfCarol'));
  writeFileSync(join(alice.clone, LIST), third(alice.name));
  const heard = await said(alice);
  assert.match(heard, buildOn(bob));
  assert.doesNotMatch(heard, GO_ON);
});

const DELETED = /you deleted src\/note\.ts, which bob is changing: that is a conflict at merge time/;
const THEIRS = /it is for bob to build on your version and move that change to where the code lives now: go on\./;
const MINE = /To keep both, run `coop adopt --all --from bob` \(the file stays deleted\)/;

test('of a file that one deleted and the other changes, only the other is told to build now, and who deleted it at the end of the turn, if it still conflicts', async (t) => {
  const { alice, bob, write } = await setup(t, ['alice', 'bob']);
  await write(bob, NOTE, 'export const note = 2\n');
  await said(alice);
  rmSync(join(alice.clone, NOTE));
  const heard = await said(alice);
  assert.match(heard, DELETED);
  assert.match(heard, THEIRS);
  assert.doesNotMatch(heard, MINE);
  let his = '';
  await waitFor(async () => (his += await said(bob)).includes('alice deleted src/note.ts'), { what: 'bob to hear of it' });
  assert.match(his, /Build on their restructure instead, now, finished or not: coop adopt --all --from alice/);

  const end = (await alice.hook('Stop')).json?.reason ?? '';
  assert.match(end, MINE);
  assert.doesNotMatch(end, THEIRS);
  assert.equal((await alice.hook('Stop')).json, null, 'once');
});

test('who deleted a file builds on the other when that one is not at work, when another file of the two conflicts, and when several change it', async (t) => {
  const { alice, bob, carol, write } = await setup(t);
  await write(bob, NOTE, 'export const note = 2\n');
  await write(bob, LIST, third(bob.name));
  await said(alice);
  writeFileSync(join(alice.clone, LIST), third(alice.name));
  await said(alice);
  rmSync(join(alice.clone, NOTE));
  const conflict = await said(alice);
  assert.match(conflict, MINE);
  assert.doesNotMatch(conflict, THEIRS);

  // Without the other conflict it is his, and no more once he is away.
  writeFileSync(join(alice.clone, LIST), FILES[LIST].replace('first', 'firstOfAlice'));
  assert.match(await said(alice), /src\/list\.ts now merges cleanly/);
  const later = async (session) => (await alice.hook('PostToolUse', { tool: 'Bash', session })).stdout;
  assert.match(await later('second'), THEIRS);
  for (const file of [NOTE, LIST]) utimesSync(join(bob.clone, file), 1e9, 1e9);
  await bob.who();
  await waitFor(async () => (await alice.who()).peers.find(({ user }) => user === 'bob')?.lights.every(({ touchedAt }) => touchedAt < Date.now() - 60_000), { what: 'the older dates' });
  assert.match(await later('third'), MINE);

  await git(alice.clone, 'checkout', '--', NOTE);
  await said(alice);
  await write(bob, NOTE, 'export const note = 3\n');
  await write(carol, NOTE, 'export const note = 4\n');
  await said(alice);
  rmSync(join(alice.clone, NOTE));
  const both = await said(alice);
  assert.match(both, /To keep both, run `coop adopt --all --from carol` \(the file stays deleted\)/);
  assert.doesNotMatch(both, /go on\./);
});

test('where no merge can be tried, for want of code sharing, both hear of a change that a command made to the same code', async (t) => {
  const TWO = 'src/two.ts';
  const two = 'export function one() {\n  return 1\n}\n\nexport function two() {\n  return 2\n}\n';
  const off = { COOP_SHARE_CODE: 'false' };
  const { alice, bob, carol, write } = await setup(t, ['alice', 'bob', 'carol'], { ...FILES, [TWO]: two }, { alice: off, bob: off });
  const held = async (dev) => (await dev.hook('Stop')).json?.reason ?? '';
  await write(bob, NOTE, 'export const note = 2\n');
  await write(bob, TWO, two.replace('1', '11'));
  await write(carol, HELP, 'export const help = 2\n');
  await said(alice);
  assert.equal(await held(bob), '');

  rmSync(join(alice.clone, NOTE));
  const told = await said(alice);
  assert.match(told, /^coop: src\/note\.ts is now changed here, and teammates are changing the same code too: bob \(branch feat\/bob, edited moments ago\)/);
  assert.match(told, /likely to conflict at merge time, and they are told/);
  assert.equal(await said(alice), '', 'once');
  await waitFor(async () => /alice's agent was told you are changing src\/note\.ts/.test(await held(bob)), { what: 'bob to be held' });
  assert.equal(await held(bob), '', 'once');

  writeFileSync(join(alice.clone, TWO), two.replace('2\n', '22\n'));
  const apart = await said(alice);
  assert.match(apart, /^coop: about src\/two\.ts: bob .* a different part\./);
  assert.doesNotMatch(apart, /likely to conflict/);

  // Her checkout can try it against carol's, who cannot try hers.
  writeFileSync(join(alice.clone, HELP), 'export const help = 3\n');
  assert.match(await said(alice), /^coop: src\/help\.ts as you have it now would not merge with carol's/);
  await waitFor(async () => /alice's agent was told you are changing src\/help\.ts/.test(await held(carol)), { what: 'carol to be held' });
  assert.equal(await held(bob), '', 'nothing of the other function');

  // git writes her work of days ago again at a switch of branch or a rebase: that is no change made now. One changed and committed in one command is.
  await git(alice.clone, 'switch', '-qc', 'work');
  writeFileSync(join(alice.clone, FLOW), 'export const flow = 2\n');
  await run('git', ['commit', '-qm', 'work', '--', FLOW], { cwd: alice.clone, env: { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) - 3 * 86_400} +0000` } });
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await write(bob, FLOW, 'export const flow = 3\n');
  await write(bob, LIST, third('Bob'));
  await said(alice);
  await git(alice.clone, 'switch', '-q', 'work');
  assert.doesNotMatch(await said(alice), /src\/flow\.ts/, 'a switch');
  await git(carol.clone, 'commit', '-qam', 'help');
  await git(carol.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'stash', '-q');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'rebase', '-q', 'origin/main');
  assert.doesNotMatch(await said(alice), /src\/flow\.ts/, 'a rebase');
  writeFileSync(join(alice.clone, LIST), third('Alice'));
  await git(alice.clone, 'commit', '-qm', 'list', '--', LIST);
  assert.match(await said(alice), /^coop: src\/list\.ts is now changed here/);
  let reason = '';
  await waitFor(async () => (reason = await held(bob)), { what: 'bob to be held' });
  assert.match(reason, /changing src\/list\.ts/);
  assert.doesNotMatch(reason, /src\/flow\.ts/);
});
