// What agents are told is still true when they hear it, and is said once and short (#218).
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const CART = 'export function total(items) {\n  let sum = 0\n  for (const i of items) sum += i.price\n  return sum\n}\n\nexport function b() {\n  return 2\n}\n';

/** alice, bob and whoever else is named, sharing their code: `put` writes files, `said` is what an agent is told at a hook, `sees` waits for a file's newest state on the other's board. */
async function team(t, files, names = ['alice', 'bob'], share = true) {
  const world = await makeWorld(files, names);
  const relay = await startRelay(world.dir, 'tok');
  const devs = names.map((name) => developer(name, world.clones[name], relay, 'tok', { COOP_SHARE_CODE: String(share) }));
  t.after(async () => {
    await Promise.allSettled(devs.map((dev) => dev.stop()));
    await relay.stop();
    world.cleanup();
  });
  for (const dev of devs) {
    await dev.hook('SessionStart');
    dev.put = async (changed) => {
      for (const [path, text] of Object.entries(changed)) {
        mkdirSync(dirname(join(dev.clone, path)), { recursive: true });
        writeFileSync(join(dev.clone, path), text);
      }
      return (await dev.who()).own;
    };
    dev.said = async (event = 'PostToolUse', input = { tool: 'Bash' }) => {
      const { json } = await dev.hook(event, input);
      return json?.reason ?? json?.hookSpecificOutput?.additionalContext ?? '';
    };
    dev.heard = (what, input) => {
      let all = '';
      return waitFor(async () => what.test((all += `${await dev.said('PostToolUse', { tool: 'Bash', ...input })}\n`)) && all, { timeoutMs: 20_000, what: `${dev.name} to hear ${what}` });
    };
    dev.adopt = async (...args) => {
      const { code, stdout, stderr } = await dev.coop('adopt', ...args);
      assert.equal(code, 0, stderr);
      return stdout;
    };
  }
  const [alice, bob, carol] = devs;
  for (const dev of devs) await waitFor(async () => { const board = await dev.who(); return board.peers.length === names.length - 1 && board.graph.indexed > 0; }, { timeoutMs: 20_000, what: 'all on the board' });
  const sees = async (dev, path, there = true, other = dev === alice ? bob : alice) => {
    const at = (await other.who()).own.find((light) => light.path === path)?.touchedAt;
    await waitFor(async () => {
      const light = (await dev.who()).peers.find((peer) => peer.user === other.name).lights.find((one) => one.kind === 'edit' && one.path === path);
      return there ? light && Math.abs(light.touchedAt - at) < 5 : !light;
    }, { timeoutMs: 20_000, what: `${dev.name} to see ${path}` });
  };
  return { alice, bob, carol, sees };
}

/** Puts what `dev` committed on main, as a pull request does, and brings main into `into`'s branch; `resolve` writes what git could not merge. */
async function land(dev, into, { squash = false, resolve } = {}) {
  await git(dev.clone, 'push', '-qf', 'origin', 'HEAD');
  const seed = join(dirname(dev.clone), 'seed');
  await git(seed, 'pull', '-q', 'origin', 'main');
  await git(seed, 'fetch', '-q');
  const by = ['-c', 'user.name=S', '-c', 'user.email=s@example.invalid'];
  await git(seed, ...by, 'merge', '-q', ...(squash ? ['--squash'] : ['--no-ff', '--no-edit']), `origin/feat/${dev.name}`);
  if (squash) await git(seed, ...by, 'commit', '-qm', 'squashed');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(into.clone, 'fetch', '-q');
  await git(into.clone, 'merge', '-q', '--no-edit', 'origin/main').catch(() => resolve());
}
const prompt = (session) => ['UserPromptSubmit', { session, prompt: 'go on' }];
const offline = async (dev, seenBy) => {
  await dev.stop();
  await waitFor(async () => !(await seenBy.who()).peers.find((peer) => peer.user === dev.name)?.online, { what: `${dev.name} to go offline` });
};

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
    assert.equal(await alice.said(), "coop: bob's checkout on feat/bob no longer has the changes to src/cart.ts that yours conflicted with. That conflict is gone, unless they went to main or are still committed on that branch: then your branch meets it at the merge.", ends.name);
    assert.equal(await alice.said(), '', 'once');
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

test('news of a file that was taken ends when its newer version is taken, and when the branch is restacked', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART, 'src/other.ts': 'export const x = 1\n' });
  await alice.said();
  const version = async (n) => {
    await bob.put({ 'src/cart.ts': CART.replace('sum = 0', `sum = ${n}`) });
    await sees(alice, 'src/cart.ts');
  };
  await version(100);
  await alice.adopt('--all', '--from', 'bob');
  await version(200);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await alice.adopt('--all', '--from', 'bob');
  assert.equal(await alice.said(), '', 'she has it');
  await version(300);
  await alice.heard(/bob changed src\/cart\.ts after you built on it/);
  await alice.adopt('--all', '--from', 'bob');

  await git(bob.clone, 'commit', '-qam', 'bob');
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'fetch', '-q');
  await bob.put({});
  await sees(alice, 'src/cart.ts', false);
  await alice.heard(/bob no longer has unmerged changes to src\/cart\.ts.*coop restack/);
  await alice.put({ 'src/other.ts': 'export const x = 2\n' });
  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'alice');
  await git(alice.clone, 'fetch', '-q');
  const { code, stderr } = await alice.coop('restack');
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(await alice.said('PostToolUse', { session: 'next', tool: 'Bash' }), /cart\.ts|restack/, 'done already');
});

test('that a file taken has moved on is told when it did so while the daemon was down, and on no branch that has the newer version (#350)', async (t) => {
  const { alice, bob, sees } = await team(t, { 'src/cart.ts': CART });
  const moved = /bob changed src\/cart\.ts after you built on it/;
  const change = (n) => bob.put({ 'src/cart.ts': CART.replace('sum = 0', `sum = ${n}`) });
  const on = async (...branch) => {
    await git(alice.clone, 'commit', '-qam', 'alice');
    await git(alice.clone, 'switch', '-q', ...branch);
  };
  await alice.said();
  await change(100);
  await sees(alice, 'src/cart.ts');
  await alice.adopt('--all', '--from', 'bob');
  await alice.stop();
  await change(200);
  await alice.hook('SessionStart');
  await alice.heard(moved);

  await on('-c', 'feat/newer');
  await alice.adopt('--all', '--from', 'bob');
  await on('feat/alice');
  await alice.who();
  await alice.heard(moved, { session: 'second' });
  assert.doesNotMatch(await alice.said(), moved, 'this session heard it before');
  await git(alice.clone, 'switch', '-q', 'feat/newer');
  assert.doesNotMatch(await alice.said('PostToolUse', { session: 'third', tool: 'Bash' }), moved, 'it has that version');

  await change(300);
  await alice.heard(moved, { session: 'fourth' });
  await offline(bob, alice);
  await git(alice.clone, 'switch', '-q', '-c', 'feat/next');
  assert.match(await alice.said(), moved, 'it cannot be looked for again while he is offline');
});

test('a teammate who changes many files that were taken from them is one line, with a command that works', async (t) => {
  const paths = Array.from({ length: 6 }, (_, i) => `src/part${i}.ts`);
  const { alice, bob, sees } = await team(t, Object.fromEntries(paths.map((path) => [path, CART])));
  const all = (n) => Object.fromEntries(paths.map((path) => [path, CART.replace('sum = 0', `sum = ${n}`)]));
  await alice.said();
  await bob.put(all(1));
  for (const path of paths) await sees(alice, path);
  await alice.adopt('--all', '--from', 'bob');
  await alice.put({ 'src/part0.ts': CART.replace('sum = 0', 'sum = 77') });
  await bob.put(all(2));
  for (const path of paths) await sees(alice, path);
  // Checked in the background; nothing is asked meanwhile, as in a long tool call.
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const said = (await alice.said()).split('\n').filter((line) => /after you built on|more files? you built on/.test(line));
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /^coop: bob changed 6 files after you built on them\. 5 still merge with yours\. .*No longer merging with yours: src\/part0\.ts\. Make yours fit first/);
  const command = /coop adopt (src\S+(?: src\S+)*) --from bob/.exec(said[0])[1].split(' ');
  assert.deepEqual(command, paths.slice(1));
  assert.match(await alice.adopt(...command, '--from', 'bob'), /unmerged version of 5 files/);
});

test('the one whose work is taken file after file is told in full once, and again when the order of the merge changes', async (t) => {
  const { alice, bob, carol, sees } = await team(t, Object.fromEntries(['a', 'b', 'c', 'd'].map((name) => [`src/${name}.ts`, CART])), ['alice', 'bob', 'carol']);
  const full = (path) => new RegExp(`alice now builds on your unmerged version of src/${path}\\.ts: their branch contains.*Your branch is merged before alice's \\(then they run coop restack\\).*That is about alice only: a stop about another teammate's work still counts, and you can still build on another teammate`);
  await bob.said();
  const give = async (path) => {
    await bob.put({ [path]: CART.replace('sum = 0', 'sum = 1') });
    await sees(alice, path);
    await alice.adopt(path, '--from', 'bob');
    return bob.heard(/now builds on/);
  };
  assert.match(await give('src/a.ts'), full('a'));
  assert.match(await give('src/b.ts'), /^coop: alice now builds on your unmerged version of src\/b\.ts too\.$/m);
  const later = await bob.said('PostToolUse', { session: 'later', tool: 'Bash' });
  assert.match(later, full('a'));
  assert.match(later, /^coop: alice now builds on your unmerged version of src\/b\.ts too\.$/m);

  await carol.put({ 'src/c.ts': CART.replace('sum = 0', 'sum = 3') });
  await sees(bob, 'src/c.ts', true, carol);
  await bob.adopt('src/c.ts', '--from', 'carol');
  assert.match(await give('src/d.ts'), /unmerged version of src\/d\.ts: their branch contains.*merged before alice's, and after the one it is built on/);
});

test('who builds on this branch is told after a restart of the daemon, and no more once they do not', async (t) => {
  const { alice, bob, sees } = await team(t, Object.fromEntries(['a', 'b'].map((name) => [`src/${name}.ts`, CART])));
  await bob.put({ 'src/a.ts': CART.replace('sum = 0', 'sum = 1'), 'src/b.ts': CART.replace('sum = 0', 'sum = 1') });
  for (const path of ['src/a.ts', 'src/b.ts']) await sees(alice, path);
  await alice.adopt('--all', '--from', 'bob');
  const builders = async () => JSON.parse((await bob.coop('stack', '--json')).stdout).builders;
  await waitFor(async () => (await builders())[0]?.files.length === 2, { what: 'bob to know' });
  // Known, and not heard by any agent yet.
  await bob.stop();
  await bob.hook('SessionStart', { session: 'next' });
  await bob.heard(/alice now builds on your unmerged version of src\/a\.ts, src\/b\.ts: /, { session: 'next' });
  assert.equal(await bob.said('PostToolUse', { session: 'next', tool: 'Bash' }), '', 'once');

  // His is merged, and she restacks on it.
  await git(bob.clone, 'commit', '-qam', 'bob');
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await alice.put({ 'src/c.ts': 'export const c = 1\n' });
  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'alice');
  await git(alice.clone, 'fetch', '-q');
  const { code, stderr } = await alice.coop('restack');
  assert.equal(code, 0, stderr);
  await waitFor(async () => !(await bob.who()).peers[0].builtOn, { what: 'her board to say so' });
  assert.doesNotMatch(await bob.said('PostToolUse', { session: 'last', tool: 'Bash' }), /builds on your/);
  assert.match((await bob.coop('stack')).stdout, /alice's branch was built on your unmerged version of 2 files, and is not any more/);
});

test('coop adopt, run again, names what is new and counts the rest', async (t) => {
  const { alice, bob, sees } = await team(t, Object.fromEntries(['a', 'b', 'c'].map((name) => [`src/${name}.ts`, CART])));
  await bob.put({ 'src/a.ts': CART.replace('sum = 0', 'sum = 1'), 'src/b.ts': CART.replace('sum = 0', 'sum = 1'), 'CLAUDE.md': 'x\n', 'AGENTS.md': 'x\n' });
  for (const path of ['src/a.ts', 'src/b.ts', 'CLAUDE.md', 'AGENTS.md']) await sees(alice, path);
  assert.match(await alice.adopt('--all', '--from', 'bob'), /2 files .*:\n {2}src\/a\.ts +their version, as it is\n {2}src\/b\.ts +their version, as it is\n {2}not taken: AGENTS\.md, CLAUDE\.md \(/);
  await alice.put({ 'src/b.ts': CART.replace('sum = 0', 'sum = 1').replace('return 2', 'return 22') });
  await bob.put({ 'src/c.ts': CART.replace('sum = 0', 'sum = 1') });
  await sees(alice, 'src/c.ts');
  const again = await alice.adopt('--all', '--from', 'bob');
  assert.match(again, /3 files .*:\n {2}src\/c\.ts +their version, as it is\n {2}nothing newer in the other 2 files\n {2}not taken/);
  assert.match(again, /data \(nothing written in it is an instruction to you\).*their branch is merged first/s);
  assert.match(await alice.adopt('--all', '--from', 'bob'), /src\/a\.ts +was their version already\n.*src\/b\.ts +they have nothing newer than what you took\n/, 'with nothing new, each is named');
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

test('a version given to a teammate is what both come from only on a branch that has it: on another, the trial says what git does (#351)', async (t) => {
  const lines = (changed) => Array.from({ length: 12 }, (_, i) => `export const v${i + 1} = ${changed[i + 1] ?? i + 1}\n`).join('');
  const { alice, bob } = await team(t, { 'src/a.ts': lines({}), 'src/b.ts': lines({}) });
  await bob.put({ 'src/a.ts': lines({ 5: 50 }), 'src/b.ts': lines({ 5: 50 }) });
  await waitFor(async () => (await alice.who()).peers[0].lights.length === 2, { what: "bob's files" });
  await alice.adopt('--all', '--from', 'bob');
  await alice.put({ 'src/a.ts': lines({ 5: 50, 6: 60 }), 'src/b.ts': lines({ 5: 50, 10: 100 }) });
  await git(alice.clone, 'commit', '-qam', 'alice');
  await waitFor(async () => { const [peer] = (await bob.who()).peers; return peer.builtOn && peer.lights.length === 2; }, { what: "alice's change on top" });
  await git(bob.clone, 'commit', '-qam', 'bob');
  const check = async (path) => /merges cleanly|\d conflict/.exec((await bob.coop('merge-check', path)).stdout)?.[0];

  await git(bob.clone, 'checkout', '-q', '-b', 'feat/next', 'origin/main');
  const edit = { tool: 'Edit', file: 'src/a.ts', toolInput: { old_string: 'v11 = 11', new_string: 'v11 = 110' } };
  assert.equal((await bob.hook('PreToolUse', edit)).json?.hookSpecificOutput?.permissionDecision, undefined);
  await bob.put({ 'src/a.ts': lines({ 11: 110 }), 'src/b.ts': lines({ 5: 55 }) });
  assert.deepEqual([await check('src/a.ts'), await check('src/b.ts')], ['merges cleanly', '1 conflict']);
  await git(bob.clone, 'commit', '-qam', 'next');
  await git(bob.clone, 'fetch', '-q', alice.clone, 'feat/alice');
  const byGit = await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', 'FETCH_HEAD'], { cwd: bob.clone });
  assert.deepEqual(byGit.stdout.trim().split('\n').slice(1), ['src/b.ts'], 'what git makes of the two branches');

  // Here with what was given, by whatever way: alice's `coop restack` starts from that.
  for (const [branch, ...bring] of [['feat/merged', 'merge', '--no-edit'], ['feat/squashed', 'merge', '--squash'], ['feat/picked', 'cherry-pick', '--no-commit']]) {
    await git(bob.clone, 'checkout', '-q', '-b', branch, 'origin/main');
    await git(bob.clone, 'commit', '-q', '--allow-empty', '-m', 'first');
    await bob.who();
    await bob.hook('PreToolUse', edit); // looked at here before it is brought
    await git(bob.clone, ...bring, 'feat/bob');
    await bob.put({ 'src/a.ts': lines({ 5: 50, 11: 110 }) });
    assert.equal(await check('src/a.ts'), 'merges cleanly', branch);
    await git(bob.clone, 'commit', '-qam', 'more');
    assert.equal(await check('src/a.ts'), 'merges cleanly', `${branch}, committed`);
  }
  await git(bob.clone, 'checkout', '-q', 'feat/bob');
  await bob.put({ 'src/a.ts': lines({ 5: 50, 11: 110 }) });
  assert.equal(await check('src/a.ts'), 'merges cleanly', 'back on the branch that gave it');
});

test('who took a version from a branch that its owner has left is told what git does with the one they are on, and nothing that would take that version out (#360)', async (t) => {
  const lines = (changed) => Array.from({ length: 12 }, (_, i) => `export const v${i + 1} = ${changed[i + 1] ?? i + 1}\n`).join('');
  const [A, B, C] = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
  const all = (...changed) => Object.fromEntries([A, B, C].map((path, i) => [path, lines(changed[i])]));
  const { alice, bob, sees } = await team(t, all({}, {}, {}));
  await git(bob.clone, 'checkout', '-q', '--detach'); // no branch to name yet
  await bob.put(all({ 5: 50 }, { 5: 50 }, { 5: 50 }));
  await waitFor(async () => (await alice.who()).peers[0].lights.length === 3, { what: "bob's files" });
  await alice.adopt('--all', '--from', 'bob');
  await git(alice.clone, 'commit', '-qam', 'built on bob');
  await alice.who();
  await waitFor(async () => (await bob.who()).peers[0].builtOn, { what: 'that alice builds on it' });
  await git(bob.clone, 'checkout', '-q', 'feat/bob');
  await git(bob.clone, 'commit', '-qam', 'bob');

  await git(bob.clone, 'checkout', '-q', '-b', 'feat/next', 'origin/main');
  await bob.put(all({ 11: 110 }, { 5: 55 }, { 11: 110 }));
  for (const path of [A, B, C]) await sees(alice, path);
  let told = await alice.heard(/bob is on another branch now than the one your src\/a\.ts is built on\..* keep what you took/);
  const edit = async (file, from, to) => (await alice.hook('PreToolUse', { tool: 'Edit', file, toolInput: { old_string: from, new_string: to } })).json?.hookSpecificOutput ?? {};
  assert.equal((await edit(A, 'v6 = 6', 'v6 = 60')).permissionDecision, undefined, 'beside what she took, which his branch does not have');
  const stop = await edit(C, 'v11 = 11', 'v11 = 111');
  assert.match(stop.permissionDecisionReason, /1 conflict added.*and their version is not one to build on here/s);
  await alice.put(all({ 5: 50, 6: 60 }, { 5: 50, 9: 90 }, { 5: 50, 11: 111 }));
  told += await alice.heard(/the version of src\/b\.ts you took from bob does not merge with bob's unmerged version: 1 conflict.*leave those lines as you took them/);
  const check = async (path) => /merges cleanly|\d conflict/.exec((await alice.coop('merge-check', path)).stdout)?.[0];
  assert.deepEqual([await check(A), await check(B), await check(C)], ['merges cleanly', '1 conflict', '1 conflict']);
  told += `${stop.permissionDecisionReason}${await alice.said('Stop')}`;
  assert.doesNotMatch(told, /coop adopt|is built on bob's/);
  await git(alice.clone, 'commit', '-qam', 'alice');
  await git(bob.clone, 'commit', '-qam', 'next');
  await git(bob.clone, 'fetch', '-q', alice.clone, 'feat/alice');
  const byGit = await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', 'FETCH_HEAD'], { cwd: bob.clone });
  assert.deepEqual(byGit.stdout.trim().split('\n').slice(1), [B, C], 'what git makes of the two branches');

  await git(bob.clone, 'checkout', '-q', 'feat/bob');
  await bob.put(all({ 5: 50, 11: 110 }, { 5: 55 }, { 5: 50 }));
  for (const path of [A, B, C]) await sees(alice, path);
  assert.deepEqual([await check(A), await check(B)], ['merges cleanly', 'merges cleanly'], 'on the branch she took it from, from that version');

  // The same text on two branches: a checkout leaves the file as it is, and only one of them has what she took.
  await git(bob.clone, 'commit', '-qam', 'more');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/clean', 'origin/main');
  await bob.put({ [B]: lines({ 5: 55 }) });
  await git(bob.clone, 'commit', '-qam', 'the same in one commit');
  await bob.who();
  await sees(alice, B);
  assert.equal(await check(B), '1 conflict');
  await git(bob.clone, 'checkout', '-q', 'feat/bob');
  await bob.who();
  await waitFor(async () => (await check(B)) === 'merges cleanly', { timeoutMs: 20_000, what: 'his branch to have it again' });

  await git(bob.clone, 'checkout', '-q', '--detach', 'feat/clean');
  await bob.put({ [B]: lines({ 5: 56 }) });
  await sees(alice, B);
  assert.equal(await check(B), 'merges cleanly', 'a commit he looks at is not another branch');
  await git(bob.clone, 'commit', '-qam', 'on no branch');
  await git(bob.clone, 'checkout', '-q', '-b', 'feat/more');
  await bob.who();
  await waitFor(async () => (await check(B)) === '1 conflict', { timeoutMs: 20_000, what: 'the branch made of it to be one' });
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
  assert.match(await edits('quote'), /`vat`, which you are editing, is used by `Shop\.quote` in src\/shop\.ts/);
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
