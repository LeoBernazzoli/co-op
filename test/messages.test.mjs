// What agents are told is still true when they hear it, and is said once and short (#218).
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { developer, git, makeWorld, run, waitFor } from './helpers.mjs';
import { CART, land, offline, prompt, team } from './messages.mjs';

test('a teammate whose branch is built on this one follows its names: only they are held', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART, 'src/fmt.ts': 'export function money(n: number) {\n  return "$" + n\n}\n' });
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await sees(bob, 'src/cart.ts');
  await bob.adopt('--all', '--from', 'alice');
  await alice.heard(/bob now builds on your unmerged version/);
  await alice.put({ 'src/label.ts': "import { money } from './fmt'\nexport const label = money(3)\n" });
  await sees(bob, 'src/label.ts');
  await bob.put({ 'src/fmt.ts': 'export function price(n: number) {\n  return "$" + n\n}\n' });
  await sees(alice, 'src/fmt.ts');

  assert.equal(await alice.said('Stop'), '', 'nothing here is hers to do');
  const told = await alice.said('PreToolUse', { tool: 'Edit', file: 'src/label.ts', toolInput: { old_string: 'money(3)', new_string: 'money(4)' } });
  assert.match(told, /src\/label\.ts uses `money`, which bob's unmerged src\/fmt\.ts no longer has\. Their branch is built on yours, so this is theirs to bring up to date: keep your names/);
  assert.doesNotMatch(told, /settle it|Tell your user/);
  assert.match(await bob.said('Stop'), /alice's unmerged src\/label\.ts uses `money`, which your src\/fmt\.ts no longer has.*only you can still fix this/s);
});

test('a conflict that ended before anyone heard of it is not told; when it comes back, it is', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /src\/cart\.ts as you have it now would not merge with bob's unmerged version/;
  const [hers, his] = [{ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') }, { 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') }];
  await alice.said();
  await alice.put(hers);
  await sees(bob, 'src/cart.ts');
  await bob.put(his);
  await sees(alice, 'src/cart.ts');
  // The trial runs in the background, and nothing but hearing of it shows that it is over.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await git(alice.clone, 'checkout', '-q', '--', 'src/cart.ts');
  await sees(bob, 'src/cart.ts', false);
  assert.equal(await alice.said('Stop'), '', 'she undid her change');
  assert.equal(await alice.said(), '');

  await alice.put(hers);
  await alice.heard(conflict);
  // Told once in this session; a later one hears it for as long as it holds.
  assert.equal(await alice.said(), '');
  await alice.heard(conflict, { session: 'later' });

  await git(bob.clone, 'checkout', '-q', '--', 'src/cart.ts');
  await bob.put({});
  await sees(alice, 'src/cart.ts', false);
  assert.doesNotMatch(await alice.said('PostToolUse', { session: 'last', tool: 'Bash' }), conflict, 'he undid his');
});

test('of a file told to conflict in some lines, that it is deleted is told to both, and that it is back (#586)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const [hers, his, lines] = [CART.replace('return 2', 'return 3'), CART.replace('return 2', 'return 4'), /cart\.ts as you have it now would not merge with (alice|bob)'s unmerged version: 1 conflict/];
  await alice.put({ 'src/cart.ts': hers });
  await sees(bob, 'src/cart.ts');
  await bob.put({ 'src/cart.ts': his });
  for (const dev of [alice, bob]) await dev.heard(lines);
  rmSync(join(alice.clone, 'src/cart.ts'));
  await alice.heard(/you deleted src\/cart\.ts, which bob is changing/);
  await bob.heard(/alice deleted src\/cart\.ts, which you are changing/);
  await alice.put({ 'src/cart.ts': hers.replace('return 3', 'return 5') });
  for (const dev of [alice, bob]) await dev.heard(lines);
});

test('a conflict that the command itself ended, or the person before a prompt, is not told (#464)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /src\/cart\.ts as you have it now would not merge with bob's unmerged version/;
  await alice.said();
  let sum = 0;
  for (const hook of [[], prompt()]) {
    await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
    const his = CART.replace('sum = 0', `sum = ${++sum + 100}`);
    await bob.put({ 'src/cart.ts': his });
    await sees(alice, 'src/cart.ts');
    await alice.heard(conflict, { session: `other-${sum}` });
    // As `git pull` does when he has pushed. Not with `put`, which looks at the tree.
    writeFileSync(join(alice.clone, 'src/cart.ts'), his);
    assert.doesNotMatch(await alice.said(...hook), conflict, hook[0]);
  }
});

test('that a file merges again is not told when the command, or the person before a prompt, put it in conflict (#464)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /src\/cart\.ts as you have it now would not merge with bob's unmerged version/;
  const merges = /src\/cart\.ts now merges cleanly/;
  await alice.said();
  for (const [value, hook] of [[3, ['PostToolUse', { session: 'command', tool: 'Bash' }]], [4, prompt('prompt')]]) {
    const hers = CART.replace('sum = 0', 'sum = 7');
    await alice.put({ 'src/cart.ts': hers });
    await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
    await sees(alice, 'src/cart.ts');
    const [{ session }, other] = [hook[1], { session: `beside-${hook[1].session}` }];
    for (const input of [{ session }, other]) await alice.heard(conflict, input);
    await bob.put({ 'src/cart.ts': CART.replace('return 2', `return ${value}`) });
    await alice.heard(merges, other);
    // Not with `put`, which looks at the tree.
    writeFileSync(join(alice.clone, 'src/cart.ts'), hers.replace('return 2', 'return 5'));
    const told = await alice.said(...hook);
    assert.match(told, conflict, session);
    assert.doesNotMatch(told, merges, session);
  }
});

test('of one who has another change in the file by then, it is said that the one in conflict is gone, and that it may be on main (#477)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const inBob = (...args) => git(bob.clone, ...args);
  const takesBack = () => inBob('checkout', '-q', '--', 'src/cart.ts');
  const lands = () => inBob('commit', '-qam', 'his').then(() => land(bob, bob));
  // Local main is not up to date: the new branch has nothing of what landed.
  const startsAnother = () => inBob('switch', '-qc', 'feat/next', 'main');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  for (const [ends, goesOn] of [[takesBack, () => {}], [lands, startsAnother]]) {
    await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
    await sees(alice, 'src/cart.ts');
    await alice.heard(/would not merge with bob's unmerged version/);
    await ends();
    await bob.put({});
    await sees(alice, 'src/cart.ts', false);
    await goesOn();
    await bob.put({ 'src/cart.ts': CART.replace('return 2', 'return 3') });
    await sees(alice, 'src/cart.ts');
    assert.equal(await alice.said(), "coop: bob's checkout on feat/bob no longer has the changes to src/cart.ts that yours conflicted with. That conflict is gone, unless they went to main or are only put aside, on a branch or in a stash: then your branch meets it at the merge.", ends.name);
    assert.equal(await alice.said(), '', 'once');
  }
});

test('a conflict goes with the changes to the branch that is made for them: not over once that one is left, over once they are taken back (#477)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const inBob = (...args) => git(bob.clone, ...args);
  const on = async (branch) => {
    await bob.put({});
    await waitFor(async () => (await alice.who()).peers[0].branch === branch, { what: `alice to see ${branch}` });
  };
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await inBob('switch', '-q', 'main');
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  await alice.heard(/would not merge with bob's unmerged version/);
  await inBob('switch', '-qc', 'feat/next');
  await on('feat/next');
  await inBob('commit', '-qam', 'his');
  await inBob('switch', '-q', 'main');
  await on('main');
  await sees(alice, 'src/cart.ts', false);
  assert.equal(await alice.said(), '', 'his commit is on the other branch');
  await inBob('switch', '-q', 'feat/next');
  await on('feat/next');
  await bob.put({ 'src/cart.ts': CART.replace('return 2', 'return 3') });
  await alice.heard(/src\/cart\.ts now merges cleanly with bob's unmerged version/);
});

test('while git has written the files of another branch and not moved HEAD, the board stays as it was, and no conflict is over (#477)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const inBob = (...args) => git(bob.clone, ...args);
  const gitDir = join(bob.clone, '.git');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  await alice.heard(/would not merge with bob's unmerged version/);
  await inBob('commit', '-qam', 'his');
  const board = async () => {
    await bob.put({});
    const [{ branch, lights }] = (await alice.who()).peers;
    return [branch, ...lights.map((light) => light.path)];
  };
  // As `git switch` does it: the files, under the lock of the index, then the index, then HEAD.
  const [files, head] = ['index.lock', 'HEAD.lock'].map((name) => join(gitDir, name));
  writeFileSync(files, '');
  writeFileSync(join(bob.clone, 'src/cart.ts'), CART);
  assert.deepEqual(await board(), ['feat/bob', 'src/cart.ts'], 'the files are being written');
  writeFileSync(head, 'ref: refs/heads/main\n');
  rmSync(files);
  await inBob('read-tree', '--reset', '-u', 'main');
  assert.deepEqual(await board(), ['feat/bob', 'src/cart.ts'], 'HEAD is not moved yet');
  assert.equal(await alice.said(), '');
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  rmSync(head);
  await waitFor(async () => (await board()).join() === 'main', { what: "bob's board on main" });
  assert.equal(await alice.said(), '', 'his commit is on the other branch');
});

test('that a conflict ended while no daemon ran here, or was not told before it stopped, is told by the next one to the session that goes on (#477)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /would not merge with bob's unmerged version/;
  const takesBack = () => bob.put({ 'src/cart.ts': CART });
  const hasAnother = () => bob.put({ 'src/cart.ts': CART.replace('return 2', 'return 3') });
  // Another trial that is clean, while the end of that conflict waits to be told: nothing but hearing of a trial shows that it is over.
  const goesOn = async () => {
    await alice.hook('SessionStart', { session: 'goes-on' });
    for (const lines of ['return 4', 'return 5']) {
      await alice.who();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await bob.put({ 'src/cart.ts': CART.replace('return 2', lines) });
    }
  };
  const ends = [
    [takesBack, /That conflict is gone/, () => alice.stop()],
    [hasAnother, /now merges cleanly/, () => alice.stop()],
    [takesBack, /That conflict is gone/, () => {}, () => sees(alice, 'src/cart.ts', false).then(() => alice.stop())],
    [hasAnother, /now merges cleanly/, () => alice.stop(), goesOn],
  ];
  for (const [end, told, before, after] of ends) {
    // Before there is a conflict: on a slow machine the answer to a later prompt tells it.
    await alice.said(...prompt('goes-on'));
    await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
    await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
    await sees(alice, 'src/cart.ts');
    await alice.heard(conflict, { session: 'goes-on' });
    await before();
    await end();
    await after?.();
    assert.doesNotMatch(await alice.heard(told, { session: 'goes-on' }), conflict);
    assert.deepEqual(JSON.parse(readFileSync(join(alice.clone, '.git/coop/memory.json'), 'utf8')).conflicts, [], 'nothing is left to tell');
  }
});

test('after a stash or a switch of branch by hand, the edit that follows a prompt is judged by the tree as it is (#464)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  await alice.adopt('--all', '--from', 'bob');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100').replace('return 2', 'return 3') });
  for (const byHand of [['stash', '-q'], ['switch', '-q', '-c', 'feat/next', 'origin/main']]) {
    await git(alice.clone, ...byHand);
    const session = byHand[0];
    await alice.hook(...prompt(session));
    const { json } = await alice.hook('PreToolUse', { session, tool: 'Edit', file: 'src/cart.ts', toolInput: { old_string: 'sum = 0', new_string: 'sum = 7' } });
    assert.match(json?.hookSpecificOutput.permissionDecisionReason ?? '', /would not merge with a teammate's unmerged version/, session);
    if (session === 'switch') break;
    await git(alice.clone, 'stash', 'pop', '-q');
    await git(alice.clone, 'commit', '-qam', 'built on his');
    await alice.who();
  }
});

test('how two changes merge is said once for all the files that do not, and again at the end of a turn or after a compaction (#1070)', async (t) => {
  const { alice, bob, sees } = await team(t, Object.fromEntries(['a', 'b', 'c', 'd'].map((name) => [`src/${name}.ts`, CART])));
  const clash = async (...names) => {
    for (const [dev, text] of [[alice, 'return 22'], [bob, 'return 3']]) await dev.put(Object.fromEntries(names.map((name) => [`src/${name}.ts`, CART.replace('return 2', text)])));
    for (const name of names) await sees(alice, `src/${name}.ts`);
  };
  /** Of each answer: the files that do not merge, and how often the rule is in it. */
  const count = (told) => [told.match(/src\/\w\.ts(?= as you have it now would not merge)/g)?.sort() ?? [], told.split('Two changes to a file merge only when').length - 1];
  await clash('a', 'b');
  assert.deepEqual(count(await alice.heard(/(?=[^]*src\/a\.ts as you have it)[^]*src\/b\.ts as you have it/)), [['src/a.ts', 'src/b.ts'], 1]);
  assert.deepEqual(count(await alice.said('UserPromptSubmit', { session: 'later', prompt: 'go on' })), [['src/a.ts', 'src/b.ts'], 1], 'a session that has not heard it');

  await clash('c');
  const told = await alice.heard(/src\/c\.ts as you have it now would not merge/);
  assert.deepEqual(count(told), [['src/c.ts'], 0]);
  assert.match(told, /src\/c\.ts as you have it now would not merge with bob's unmerged version: 1 conflict, in `b` \(your line 8\)\. Both sides of each conflict: coop merge-check src\/c\.ts/);

  await alice.hook('SessionStart', { extra: { source: 'compact' } });
  await clash('d');
  assert.deepEqual(count(await alice.heard(/src\/d\.ts as you have it now would not merge/)), [['src/d.ts'], 1], 'after a compaction');
  // The first two also, if alice's checkout is the one of the two that goes on.
  assert.equal(count(await alice.said('Stop', { session: 'later' }))[1], 1, 'the end of a turn, though it was heard');
});

test('what held a session once does not hold it again when its daemon is another one, and a state file without it is read as before', async (t) => {
  const name = 'export function money(n) {\n  return n\n}\n';
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART, 'src/old.ts': CART, 'src/fmt.ts': CART });
  const memory = join(alice.clone, '.git/coop/memory.json');
  rmSync(join(bob.clone, 'src/old.ts'));
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100'), 'src/fmt.ts': `${name}\n${CART}` });
  for (const path of ['src/cart.ts', 'src/old.ts', 'src/fmt.ts']) await sees(alice, path);
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7'), 'src/old.ts': CART.replace('sum = 0', 'sum = 7'), 'src/fmt.ts': `${CART}\n${name}` });
  /** All that holds a session, turn by turn, until it may finish. */
  const holds = async (session) => {
    let all = '';
    for (let one; (one = await alice.said('Stop', { session })); ) all += one;
    return all;
  };
  const ALL = [/src\/cart\.ts as you have it now would not merge with bob's/, /bob deleted or moved src\/old\.ts, which you changed/, /src\/fmt\.ts adds `money`, and bob's/];
  /** The next daemon knows all of it by now: another session is held for it. */
  const again = async (session) => {
    let all = '';
    await waitFor(async () => (all += await holds(session)) && ALL.every((what) => what.test(all)), { timeoutMs: 20_000, what: `${session} to be held for all` });
  };
  await again('first');
  assert.doesNotMatch(readFileSync(memory, 'utf8'), /sum =|return n/, 'no code');

  // She goes on in them, with no more in conflict: told of, they are the same.
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 8'), 'src/old.ts': CART.replace('sum = 0', 'sum = 8') });
  assert.equal(await holds('first'), '');
  await alice.stop();
  // One more daemon in between, which could try nothing.
  await offline(bob, alice);
  await alice.stop();
  await bob.who();
  await again('second');
  assert.equal(await holds('first'), '');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 8').replace('return 2', 'return 7') });
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100').replace('return 2', 'return 8') });
  await sees(alice, 'src/cart.ts');
  assert.match(await holds('first'), /src\/cart\.ts .*2 conflicts/, 'one more is news');

  await alice.stop();
  const saved = JSON.parse(readFileSync(memory, 'utf8'));
  writeFileSync(memory, JSON.stringify({ ...saved, sessions: saved.sessions.map(({ id, prompt, promptAt, lastSeen }) => ({ id, prompt, promptAt, lastSeen })) }));
  await again('first');
});

test('three holds are the most for one prompt, not for a session', async (t) => {
  const { alice, bob } = await team(t, { 'src/cart.ts': CART });
  await alice.said();
  const note = async (text) => {
    await bob.coop('msg', 'send', 'alice', text);
    await waitFor(async () => (await alice.coop('msg', 'inbox')).stdout.includes(text), { what: text });
    return alice.said('Stop');
  };
  for (const text of ['one', 'two', 'three']) assert.match(await note(text), new RegExp(`"${text}"`));
  assert.equal(await note('four'), '');
  // What held a turn, back as a prompt, is not a new one.
  await alice.said('UserPromptSubmit', { prompt: 'coop: before you finish, this arrived since your last step:' });
  assert.equal(await note('five'), '');
  await alice.said('UserPromptSubmit', { prompt: 'now the footer' });
  assert.match(await note('six'), /"six"/);
});

test('word that someone edits a file anyway ends with the change it was about, and comes again with the next one', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART }, undefined, false);
  const anyway = /bob's agent was told you are changing src\/cart\.ts and is editing it anyway\. It may conflict there at merge time;/;
  const goesOn = async (session) => {
    await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
    await sees(bob, 'src/cart.ts');
    const edit = { session, tool: 'Edit', file: 'src/cart.ts', toolInput: { old_string: 'sum = 0', new_string: 'sum = 100' } };
    assert.match(JSON.stringify((await bob.hook('PreToolUse', edit)).json), /deny/);
    assert.doesNotMatch(JSON.stringify((await bob.hook('PreToolUse', edit)).json) ?? '', /deny/);
  };
  await goesOn('bob-1');
  await alice.heard(anyway);
  await goesOn('bob-again');
  // Nothing but hearing of it would show that it came: a note sent after it does.
  await bob.coop('msg', 'send', 'alice', 'after it');
  assert.doesNotMatch(await alice.heard(/after it/), anyway, 'the first word still stands');
  await git(alice.clone, 'checkout', '-q', '--', 'src/cart.ts');
  await alice.put({});
  assert.equal(await alice.said('Stop', { session: 'later' }), '', 'nothing of hers is left there');
  await sees(bob, 'src/cart.ts', false);
  await goesOn('bob-2');
  await alice.heard(anyway);

  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  assert.match(await alice.said(...prompt('while')), anyway);
  await git(bob.clone, 'checkout', '-q', '--', 'src/cart.ts');
  await bob.put({});
  await sees(alice, 'src/cart.ts', false);
  assert.doesNotMatch(await alice.said(...prompt('undone')), anyway, 'he took his change back');
});

test('on a new branch no session is told of a conflict in a file that is as on main there; back on the old one, it is', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /src\/cart\.ts as you have it now would not merge with bob's unmerged version/;
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await alice.heard(conflict);
  await git(alice.clone, 'commit', '-qam', 'alice');
  await git(alice.clone, 'checkout', '-q', '-b', 'feat/next', 'origin/main');
  assert.doesNotMatch(await alice.said(...prompt('prompt')), conflict);
  await git(alice.clone, 'checkout', '-q', 'feat/alice');
  await alice.heard(conflict, { session: 'back' });
  await git(alice.clone, 'reset', '-q', '--hard', 'origin/main');
  assert.doesNotMatch(await alice.said('PostToolUse', { session: 'tool', tool: 'Bash' }), conflict);
});

test('the way out of a conflict is said in full to a session that has not heard it, whatever another was told (#359)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const [gone, again] = [/bob deleted src\/cart\.ts, which you are changing: that is a conflict at merge time\. /, /Same way out: coop adopt --all --from bob\./];
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  rmSync(join(bob.clone, 'src/cart.ts'));
  await bob.put({});
  assert.doesNotMatch(await alice.heard(gone, { session: 'first' }), again);
  assert.match(await alice.said('Stop', { session: 'held' }), /you are about to finish, and bob deleted or moved src\/cart\.ts.*Run `coop adopt --all --from bob`/);
  await bob.put({ 'src/cart.ts': CART });
  await alice.heard(/That conflict is gone|merges cleanly/, { session: 'first' });
  rmSync(join(bob.clone, 'src/cart.ts'));
  await bob.put({});
  await sees(alice, 'src/cart.ts');
  await alice.heard(again, { session: 'first' });
  await alice.heard(again, { session: 'held' });
  const told = await alice.heard(gone, { session: 'second' });
  assert.match(told, /Build on their restructure instead.*coop adopt --all --from bob/);
  assert.doesNotMatch(told, again);
});

test('that a conflict is gone is told to a session that heard of it, resumed too, and not to a new one', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await alice.heard(/would not merge with bob's unmerged version/, { session: 'first' });
  await alice.hook('SessionEnd', { session: 'first' });
  await git(bob.clone, 'checkout', '-q', '--', 'src/cart.ts');
  await bob.put({});
  await sees(alice, 'src/cart.ts', false);
  assert.doesNotMatch(await alice.said(...prompt('new')), /That conflict is gone/);
  await alice.hook('SessionStart', { session: 'first', extra: { source: 'resume' } });
  assert.match(await alice.said(...prompt('first')), /That conflict is gone/);
});

test('work that is merged and here is nobody\'s unmerged work, with its author online or not; a commit both have only on their branches is', async (t) => {
  const { alice, bob } = await team(t, { 'src/cart.ts': CART }, undefined, false);
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await git(alice.clone, 'commit', '-qam', 'alice');
  await alice.who();
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD');
  await waitFor(async () => (await bob.who()).peers[0].lights[0]?.commit, { what: 'bob to see her commit' });
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'merge', '-q', 'origin/feat/alice');
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7').replace('return 2', 'return 22') });
  await offline(alice, bob);
  assert.match(await bob.said(...prompt('shared')), /\n- alice \(branch feat\/alice\): unmerged changes in src\/cart\.ts when they went offline\n/, 'not that his own change there may conflict: he has hers');

  await alice.who();
  await waitFor(async () => (await bob.who()).peers[0].online, { what: 'alice to be back' });
  await land(alice, bob);
  assert.deepEqual((await bob.who()).peers[0].lights, []);
  assert.match(await bob.said(...prompt('landed')), /\n- alice \(branch feat\/alice\): no unmerged changes on this branch\n/);
  const about = (tool, toolInput) => ['PreToolUse', { session: 'landed', tool, file: 'src/cart.ts', toolInput }];
  assert.equal(await bob.said(...about('Read')), '');
  assert.equal((await bob.hook(...about('Edit', { old_string: 'sum = 7', new_string: 'sum = 8' }))).stdout, '');
  await offline(alice, bob);
  assert.equal(await bob.said(...prompt('offline')), '');
});

test('a conflict resolved while the teammate is offline is not told to later sessions; one that stands is', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /src\/cart\.ts as you have it now would not merge with alice's unmerged version/;
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await git(alice.clone, 'commit', '-qam', 'alice');
  await sees(bob, 'src/cart.ts');
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await bob.heard(conflict);
  await offline(alice, bob);
  const open = await bob.said(...prompt('open'));
  assert.match(open, conflict);
  assert.match(open, /- alice \(branch feat\/alice\): unmerged changes in src\/cart\.ts when they went offline\n/, 'not that it cannot be tried whether the two merge (#351)');
  await git(bob.clone, 'commit', '-qam', 'bob');
  const resolved = { 'src/cart.ts': CART.replace('sum = 0', 'sum = 107') };
  await land(alice, bob, { squash: true, resolve: () => bob.put(resolved) });
  await git(bob.clone, 'commit', '-qam', 'merge main');
  assert.doesNotMatch(await bob.said(...prompt('resolved')), conflict);
});

test('of a class, only the member that uses what is edited is said to; one not here yet counts with its class', async (t) => {
  const shop = "import { vat } from './vat'\nexport class Shop {\n  quote() {\n    return vat(1)\n  }\n  names() {\n    return ['a']\n  }\n}\n";
  const { alice, bob, sees } = await team(t, { 'src/vat.ts': 'export function vat(n: number) {\n  return n * 2\n}\n', 'src/shop.ts': shop });
  const edits = async (session) => {
    await sees(bob, 'src/shop.ts');
    return bob.said('PreToolUse', { session, tool: 'Edit', file: 'src/vat.ts', toolInput: { old_string: 'n * 2', new_string: 'n * 3' } });
  };
  await alice.put({ 'src/shop.ts': shop.replace("'a'", "'b'") });
  assert.equal(await edits('names'), '');
  await alice.put({ 'src/shop.ts': shop.replace('vat(1)', 'vat(3)') });
  assert.match(await edits('quote'), /`vat` is used by `Shop\.quote` in src\/shop\.ts/);
  await alice.put({ 'src/shop.ts': shop.replace('  names()', '  total() {\n    return vat(4)\n  }\n  names()') });
  assert.match(await edits('total'), /is used by `Shop\.total` in src\/shop\.ts/);
});

test('a stop about a deleted file says that the edit does not merge with a third version either', async (t) => {
  const { alice, bob, carol, sees } = await team(t, { 'src/cart.ts': CART }, ['alice', 'bob', 'carol']);
  rmSync(join(bob.clone, 'src/cart.ts'));
  await bob.put({});
  await carol.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts', true, bob);
  await sees(alice, 'src/cart.ts', true, carol);
  const { json } = await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/cart.ts', toolInput: { old_string: 'sum = 0', new_string: 'sum = 7' } });
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /bob \(branch [^)]*\) deleted this file.*Also changing this file: carol .*This edit does not merge with their version either: coop show \S+ --from carol --diff\./s);
});

test('a name a teammate removes after the hold about the first one is told at the end of a later turn, once', async (t) => {
  const api = 'export const getUser = () => 1\n\nexport const saveUser = () => 2\n';
  const { alice, bob, sees } = await team(t, { 'src/api.ts': api });
  await alice.put({ 'src/page.ts': "import { getUser, saveUser } from './api'\nexport const page = [getUser(), saveUser()]\n" });
  await alice.said();
  await bob.put({ 'src/api.ts': api.replace('getUser', 'loadUser') });
  await sees(alice, 'src/api.ts');
  assert.match(await alice.said('Stop'), /you are about to finish, and src\/page\.ts uses `getUser`/);
  assert.equal(await alice.said('Stop'), '');
  await bob.put({ 'src/api.ts': api.replace('getUser', 'loadUser').replace('saveUser', 'storeUser') });
  await sees(alice, 'src/api.ts');
  const held = await alice.said('Stop');
  assert.match(held, /src\/page\.ts uses `saveUser`, which bob's unmerged src\/api\.ts no longer has\. Same way out/);
  assert.doesNotMatch(held, /getUser/);
  assert.equal(await alice.said('Stop'), '');
});

test('a conflict between the version a file is built on and a third one is not told as her own', async (t) => {
  const { alice, bob, carol, sees } = await team(t, { 'src/cart.ts': CART }, ['alice', 'bob', 'carol']);
  const his = CART.replace('sum = 0', 'sum = 44');
  await bob.put({ 'src/cart.ts': his });
  await carol.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 444') });
  await sees(alice, 'src/cart.ts', true, bob);
  await sees(alice, 'src/cart.ts', true, carol);
  await alice.adopt('src/cart.ts', '--from', 'bob');
  await alice.put({ 'src/cart.ts': his.replace('return 2', 'return 3') });
  const told = await alice.heard(/does not merge with carol's/);
  assert.match(told, /the version of src\/cart\.ts you took from bob does not merge with carol's unmerged version: 1 conflict, in `total` \(your line 2\)\. .*leave those lines as you took them/);
  assert.doesNotMatch(told, /copy it exactly/);
  // The same lines are hers once she no longer builds on his version: news, though neither file changed.
  assert.equal((await alice.coop('adopt', '--drop', 'src/cart.ts')).code, 0);
  assert.match(await alice.said('Stop'), /src\/cart\.ts as you have it now would not merge with carol's unmerged version: 1 conflict/);
  // One of her own there is told as any other.
  await carol.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 444').replace('return 2', 'return 5') });
  await alice.heard(/src\/cart\.ts as you have it now would not merge with carol's unmerged version: 2 conflicts/);
});

test('coop merge-check labels a conflict between a version that was taken and a third one by whose it is, as the note does (#400)', async (t) => {
  const { alice, bob, carol, sees } = await team(t, { 'src/cart.ts': CART }, ['alice', 'bob', 'carol']);
  const [his, hers] = [CART.replace('sum = 0', 'sum = 44'), CART.replace('sum = 0', 'sum = 444')];
  await bob.put({ 'src/cart.ts': his });
  await carol.put({ 'src/cart.ts': hers });
  await sees(alice, 'src/cart.ts', true, bob);
  await sees(alice, 'src/cart.ts', true, carol);
  await alice.adopt('src/cart.ts', '--from', 'bob');
  await alice.put({ 'src/cart.ts': his.replace('return 2', 'return 3') });
  await alice.heard(/you took from bob does not merge with carol's/);
  const check = async () => (await alice.coop('merge-check', '--from', 'carol')).stdout;
  const alone = await check();
  assert.match(alone, /1 conflict\n[^]*bob's, as you took it:\n[^]*sum = 44\n[^]*between the version you took and theirs/);
  assert.doesNotMatch(alone, /yours|Move your change/);
  // One of her own beside it: each by whose it is, and what to do with hers.
  await carol.put({ 'src/cart.ts': hers.replace('return 2', 'return 5') });
  assert.match(await alice.heard(/would not merge with carol's/), /2 conflicts, in `b` \(your line 8\); `total` \(your line 2; you took it from bob: leave it as it is\)\./);
  assert.match(await check(), /bob's, as you took it:\n[^]*sum = 44\n[^]*yours:\n[^]*return 3\n[^]*Move your change[^]*between the version you took and theirs/);
});

test('a conflict of her own that git joins with one between two others is told as her own', async (t) => {
  const { alice, bob, carol, sees } = await team(t, { 'src/cart.ts': CART }, ['alice', 'bob', 'carol']);
  const his = CART.replace('sum = 0', 'sum = 44');
  await bob.put({ 'src/cart.ts': his });
  await carol.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 444').replace('i.price', 'i.cost') });
  await sees(alice, 'src/cart.ts', true, bob);
  await sees(alice, 'src/cart.ts', true, carol);
  await alice.adopt('src/cart.ts', '--from', 'bob');
  const elsewhere = his.replace('return 2', 'return 3');
  await alice.put({ 'src/cart.ts': elsewhere });
  await alice.heard(/That is between those two versions/);
  // Still one conflict, now with a line of hers in it.
  await alice.put({ 'src/cart.ts': elsewhere.replace('i.price', 'i.price * i.qty') });
  const told = await alice.heard(/does not merge with carol's|would not merge with carol's/);
  assert.match(told, /src\/cart\.ts as you have it now would not merge with carol's unmerged version: 1 conflict/);
  assert.doesNotMatch(told, /between those two versions/);
  assert.equal(await alice.said(), '', 'once');
});

test('each subagent is stopped for itself, and a note waits for the session that started them', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART }, undefined, false);
  await alice.said();
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  const edit = async (agent_id, to) => JSON.stringify((await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/cart.ts', toolInput: { old_string: 'sum = 0', new_string: to }, extra: { agent_id } })).json);
  assert.match(await edit('one', 'sum = 1'), /deny/);
  assert.match(await edit('two', 'sum = 2'), /deny/);
  assert.doesNotMatch(await edit('two', 'sum = 2'), /deny/);
  await bob.coop('msg', 'send', 'alice', 'hello');
  await waitFor(async () => (await alice.coop('msg', 'inbox')).stdout.includes('hello'), { what: 'the note' });
  assert.equal(await alice.said('PostToolUse', { tool: 'Bash', extra: { agent_id: 'one' } }), '');
  assert.match(await alice.said(), /note from bob/);
});

test('a session of another checkout that only reads a file here hears who is on it, and leaves the notes to a session of this one', async (t) => {
  const { alice, bob, carol, sees } = await team(t, { 'src/cart.ts': CART }, ['alice', 'bob', 'carol'], false);
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(carol, 'src/cart.ts', true, bob);
  await bob.coop('msg', 'send', 'carol', 'hello');
  await waitFor(async () => (await carol.coop('msg', 'inbox')).stdout.includes('hello'), { what: 'the note' });
  const read = { tool: 'Read', absoluteFile: join(carol.clone, 'src/cart.ts') };
  const told = `${await alice.said('PreToolUse', read)}\n${await alice.said('PostToolUse', read)}`;
  assert.match(told, /heads-up about src\/cart\.ts: bob/);
  assert.doesNotMatch(told, /note from bob|other developers' agents/);
  assert.match(await carol.said(), /note from bob/);
});

test('a conflict that only a subagent heard of is not told to it again when it comes back', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const conflict = /would not merge with bob's unmerged version/;
  const hers = { 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') };
  const one = { tool: 'Bash', extra: { agent_id: 'one' } };
  await alice.said('PostToolUse', one);
  await bob.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 100') });
  await sees(alice, 'src/cart.ts');
  await alice.put(hers);
  await alice.heard(conflict, one);
  await git(alice.clone, 'checkout', '-q', '--', 'src/cart.ts');
  await alice.put({});
  assert.equal(await alice.said('PostToolUse', one), '');
  await alice.put(hers);
  // The trial runs in the background, and nothing but hearing of it shows that it is over.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(await alice.said('PostToolUse', one), '');
  await alice.heard(conflict);
});

test('at the end of a turn, what may not fit is read before the many files that have nothing to do with it', async (t) => {
  const others = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`src/a${i}.ts`, `export const a${i} = 1\n`]));
  const lib = 'export const old = () => 1\n';
  const { alice, bob, sees } = await team(t, { 'src/lib.ts': lib, 'src/seed.ts': 'export const seed = 1\n', ...others });
  await bob.put({ 'src/seed.ts': 'export const seed = 2\n' });
  await sees(alice, 'src/seed.ts');
  await alice.adopt('src/seed.ts', '--from', 'bob');
  await alice.put({ 'src/lib.ts': lib.replace('old', 'fresh') });
  await bob.put({ ...Object.fromEntries(Object.entries(others).map(([path, text]) => [path, text.replace('= 1', '= 2')])), 'src/user.ts': "import { old } from './lib'\nexport const user = old()\n" });
  await sees(alice, 'src/user.ts');
  assert.match(await alice.said('Stop'), /bob's unmerged src\/user\.ts uses `old`, which your src\/lib\.ts no longer has/);
});

test('coop adopt off any branch says how to get on one', async (t) => {
  const { alice } = await team(t, { 'src/cart.ts': CART });
  await git(alice.clone, 'checkout', '-q', '--detach');
  assert.match((await alice.coop('adopt', '--all', '--from', 'bob')).stderr, /check out a branch first \(git switch -c <name> keeps your changes\), then run this again/);
});

test('a new link to the relay does not move the time of a file nobody touched', async (t) => {
  const world = await makeWorld({ 'src/cart.ts': CART }, ['alice']);
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => relay.once('listening', resolve));
  let [late, links] = [0, 0];
  relay.on('connection', (ws) => ws.once('message', () => {
    links++;
    ws.send(JSON.stringify({ t: 'welcome', now: Date.now() + late, peers: [], plans: [], notes: [], decisions: [] }));
  }));
  const alice = developer('alice', world.clones.alice, { url: `ws://127.0.0.1:${relay.address().port}` }, 'tok');
  t.after(async () => {
    await alice.stop();
    for (const ws of relay.clients) ws.terminate();
    relay.close();
    world.cleanup();
  });
  writeFileSync(join(alice.clone, 'src/cart.ts'), `${CART}// hers\n`);
  await alice.hook('SessionStart');
  const at = async (count) => {
    await waitFor(async () => links >= count && (await alice.who()).connected, { timeoutMs: 20_000, what: `link ${count}` });
    return (await alice.who()).own[0].touchedAt;
  };
  const again = async (ms) => {
    late = ms;
    const count = links + 1;
    for (const ws of relay.clients) ws.terminate();
    return at(count);
  };
  const first = await at(1);
  assert.equal(await again(300), first);
  assert.ok(Math.abs((await again(60_000)) - first - 60_000) < 1000, 'a clock that is off is still set by the relay');
});

const DARK = 'Add dark mode: a switch in the header that turns the colours dark and remembers the choice. Until somebody touches it, it follows the system.';
const taskOf = async (dev, name) => (await dev.who()).peers.find((peer) => peer.user === name).what;
const gives = (dev, text, more = {}) => dev.said('UserPromptSubmit', { prompt: text, ...more });
/** Waits until `dev` has `what` as the task of `name`. */
const hasTask = (dev, name, what) => waitFor(async () => (await taskOf(dev, name)) === what, { timeoutMs: 20_000, what: `${dev.name} to have "${what}"` });

test('a short prompt does not take the place of the task it goes on with', async (t) => {
  const { alice, bob } = await team(t, { 'src/cart.ts': CART });
  await gives(alice, DARK);
  await gives(alice, 'yes, go on');
  await gives(alice, 'ok, commit it');
  await hasTask(bob, 'alice', `${DARK}; then: ok, commit it`);
  // What held a turn and comes back as a prompt is not hers.
  await gives(alice, 'coop: before you finish, this arrived since your last step:');
  await gives(alice, `and ${'x'.repeat(90)}`);
  await hasTask(bob, 'alice', `${DARK.slice(0, 98)}; then: and ${'x'.repeat(90)}`);
  const next = 'Translate the whole footer into Italian and German, with the dates as they are written in each of the two countries.';
  await gives(alice, next);
  await hasTask(bob, 'alice', next);
});

test('a task ends when nothing of what it changed is unmerged any more, and not before its first change', async (t) => {
  const { alice, bob } = await team(t, { 'src/cart.ts': CART });
  await gives(alice, 'Fix the login bug');
  await git(alice.clone, 'switch', '-qc', 'fix/login');
  await gives(alice, 'yes, go on');
  await hasTask(bob, 'alice', 'Fix the login bug; then: yes, go on');
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await alice.said('PostToolUse', { tool: 'Edit', file: 'src/cart.ts' });
  await git(alice.clone, 'commit', '-qam', 'login');
  await gives(alice, 'ok, push it');
  await hasTask(bob, 'alice', 'Fix the login bug; then: ok, push it');

  await git(alice.clone, 'switch', '-qc', 'feat/basket', 'origin/main');
  await gives(alice, 'Rename cart to basket');
  await hasTask(bob, 'alice', 'Rename cart to basket');
  await gives(alice, 'yes, go on');
  await hasTask(bob, 'alice', 'Rename cart to basket; then: yes, go on');
});

test('at a later prompt a session is told who was given another task since, once', async (t) => {
  const { alice, bob } = await team(t, { 'src/cart.ts': CART });
  await gives(alice, 'Translate the footer');
  await hasTask(bob, 'alice', 'Translate the footer');
  assert.match(await gives(bob, 'Fix a typo in the README'), /alice .*"Translate the footer"/);
  assert.equal(await gives(bob, 'yes'), '', 'she still does that');
  await gives(alice, DARK);
  await hasTask(bob, 'alice', DARK);
  assert.equal(await bob.said(), '', 'no tool call brings it');
  // Before he has written anything, and before she has.
  assert.ok((await gives(bob, 'Please add a night theme')).includes(`- alice (branch feat/alice): no unmerged changes on this branch; their task, in their words: "${DARK}"`));
  assert.equal(await gives(bob, 'yes, go on'), '');
});

test('a short prompt of hers, or a second session beside it, does not make her task news again', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART, 'src/page.ts': 'export const page = 1\n' });
  await gives(alice, DARK);
  await hasTask(bob, 'alice', DARK);
  assert.match(await gives(bob, 'Please add a night theme'), /Add dark mode/);
  for (const words of ['yes, go on', 'ok, commit it']) {
    await gives(alice, words);
    await hasTask(bob, 'alice', `${DARK}; then: ${words}`);
    assert.equal(await gives(bob, 'go on'), '');
  }
  await alice.put({ 'src/page.ts': 'export const page = 2\n' });
  await sees(bob, 'src/page.ts');
  const read = await bob.said('PreToolUse', { tool: 'Read', file: 'src/page.ts' });
  assert.match(read, /heads-up about src\/page\.ts: alice/);
  assert.doesNotMatch(read, /their task/, 'told at the prompt');
  const next = `Show the prices of the cart in the currency of the visitor${', and round them as it does'.repeat(3)}`;
  await gives(alice, next);
  await alice.put({ 'src/cart.ts': CART.replace('sum = 0', 'sum = 7') });
  await sees(bob, 'src/cart.ts');
  assert.match(await bob.said('PreToolUse', { tool: 'Read', file: 'src/cart.ts' }), /their task, in their words: "Show the prices/);
  assert.equal(await gives(bob, 'go on'), '', 'told at the read');

  // Told of the one that is new, and by the next daemon of none.
  await gives(alice, 'Translate the footer', { session: 'second' });
  await waitFor(async () => /in another session: /.test(await taskOf(bob, 'alice')), { what: 'both tasks' });
  assert.match(await gives(bob, 'go on'), /Translate the footer/);
  assert.equal(await gives(bob, 'go on'), '');
  await bob.stop();
  assert.doesNotMatch(readFileSync(join(bob.clone, '.git', 'coop', 'memory.json'), 'utf8'), /dark mode|Translate the footer/, 'no words of hers are kept');
  await bob.said('SessionStart', { extra: { source: 'resume' } });
  await waitFor(async () => /in another session: /.test(await taskOf(bob, 'alice')), { what: 'her board again' });
  assert.equal(await gives(bob, 'go on'), '');
});
