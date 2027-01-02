// Whose code a command takes: one person's two checkouts, a name with an apostrophe, a file co-op
// never writes, and what the commands say without a connection or with a name nobody has (#213).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { COOP, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const CART = 'src/cart.ts';
const CI = '.github/workflows/ci.yml';
const LOGO = 'logo.png';
const KEYS = 'src/.env';
const FILES = { [CART]: 'one()\ntwo()\nthree()\nfour()\nfive()\n', 'src/other.ts': 'export const x = 1\n', 'src/more.ts': 'export const y = 1\n', [LOGO]: '\0a\n', [KEYS]: 'a\n', [CI]: 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n' };

/** `people`: by folder, the name each works under. */
async function setup(t, people) {
  const world = await makeWorld(FILES, Object.keys(people));
  const relay = await startRelay(world.dir, 'which-token');
  const devs = Object.fromEntries(Object.entries(people).map(([dir, name]) => [dir, developer(name, world.clones[dir], relay, 'which-token', { COOP_SHARE_CODE: 'true' })]));
  t.after(async () => {
    for (const dev of Object.values(devs)) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  return { relay, ...devs };
}
const board = async (dev, size) => waitFor(async () => (await dev.who()).peers.filter((peer) => peer.online).length === size, { timeoutMs: 20_000, what: `${size} online teammates` });
const change = async (dev, file, from, to) => {
  writeFileSync(join(dev.clone, file), FILES[file].replace(from, to));
  await dev.hook('PostToolUse', { tool: 'Edit', file, toolInput: { old_string: from, new_string: to } });
};
const sees = (dev, branch, file) => waitFor(async () => (await dev.who()).peers.some((p) => p.branch === branch && p.lights.some((l) => l.path === file)), { timeoutMs: 20_000, what: `${branch}'s ${file}` });
const stopped = async (dev, file, from, to) => (await dev.hook('PreToolUse', { tool: 'Edit', file, toolInput: { old_string: from, new_string: to } })).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
/** The `coop adopt` of a stop, run as an agent's shell would. */
const runIt = (dev, message) => {
  const command = /coop adopt --all --from .+?(?=, then |`|\n|$)/.exec(message)?.[0];
  assert.ok(command, message);
  return run('/bin/sh', ['-c', command.replace('coop', () => `'${process.execPath}' '${COOP}'`)], { cwd: dev.clone });
};
const posix = { skip: process.platform === 'win32' && 'needs sh' };

test('of one person with two checkouts, commands and messages name the branch, and a name alone is never a guess', posix, async (t) => {
  const { maya1, maya2, bob } = await setup(t, { maya1: 'maya', maya2: 'maya', bob: 'bob' });
  const GIVEN = `feat/${'long-'.repeat(20)}q&a`;
  // As it is shown, and written into commands.
  const LONG = GIVEN.replace('&', '-');
  await git(maya2.clone, 'checkout', '-q', '-b', GIVEN);
  for (const dev of [maya1, maya2, bob]) await dev.hook('SessionStart');
  await board(bob, 2);
  await change(maya1, 'src/other.ts', '1', '2');
  await sees(bob, 'feat/maya1', 'src/other.ts');
  // The only one of the two that changed anything is the one that is meant.
  assert.match((await bob.coop('show', 'src/other.ts', '--from', 'maya')).stdout, /x = 2/);

  await change(maya1, CART, 'five()', 'five(1)');
  await change(maya2, CART, 'one()', 'one(2)');
  await sees(bob, 'feat/maya1', CART);
  await sees(bob, LONG, CART);
  const stop = await stopped(bob, CART, 'one()', 'one(7)');
  assert.ok(stop.includes(`coop adopt --all --from maya:${LONG}, then`), stop);

  const which = `say which: --from maya:feat/${LONG.slice(5)} | maya:feat/maya1`;
  for (const args of [['adopt', '--all'], ['adopt', CART], ['show', CART]]) {
    const refused = await bob.coop(...args, '--from', 'maya');
    assert.equal(refused.code, 1, refused.stdout);
    assert.ok(refused.stderr.includes(which), refused.stderr);
  }
  assert.ok((await bob.coop('show', CART)).stderr.includes(which), 'nor when no name is given');
  assert.equal(readFileSync(join(bob.clone, CART), 'utf8'), FILES[CART]);
  assert.match((await bob.coop('show', CART, '--from', 'Maya:feat/maya1')).stdout, /five\(1\)/);
  for (const branch of [GIVEN, LONG]) assert.match((await bob.coop('show', CART, '--from', `maya:${branch}`)).stdout, /one\(2\)/, branch);

  await change(bob, CART, 'one()', 'one(7)');
  const check = (await bob.coop('merge-check')).stdout;
  assert.ok(check.includes(`with maya:${LONG}'s unmerged version: 1 conflict`), check);
  assert.match(check, /with maya:feat\/maya1's unmerged version: merges cleanly/);
  assert.doesNotMatch((await bob.coop('merge-check', '--from', 'maya:feat/maya1')).stdout, /conflict/);
  writeFileSync(join(bob.clone, CART), FILES[CART]);

  const taken = await runIt(bob, stop);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(readFileSync(join(bob.clone, CART), 'utf8'), /^one\(2\)/);
  assert.equal(readFileSync(join(bob.clone, 'src/other.ts'), 'utf8'), FILES['src/other.ts']);

  // The same branch name in both: the longer form does not tell them apart either.
  await git(maya2.clone, 'checkout', '-q', '-B', 'feat/maya1');
  await waitFor(async () => (await maya2.who()).branch === 'feat/maya1');
  await waitFor(async () => (await bob.who()).peers.every((peer) => peer.branch === 'feat/maya1'), { timeoutMs: 20_000, what: 'both on one branch' });
  const same = await bob.coop('adopt', CART, '--from', 'maya:feat/maya1');
  assert.equal(same.code, 1);
  assert.match(same.stderr, /2 checkouts .* on a branch called feat\/maya1, and coop cannot tell them apart/);

  // With one of them away, the name is enough again.
  await maya2.stop();
  await board(bob, 1);
  assert.equal((await bob.who()).peers.find((peer) => peer.online).as, undefined);
  assert.match((await bob.coop('show', CART, '--from', 'maya')).stdout, /five\(1\)/);
});

test("what is told of one person's checkouts names the one it is about, and a note to that one arrives (#462)", async (t) => {
  const { maya1, maya2, bob, carol } = await setup(t, { maya1: 'maya', maya2: 'maya', bob: 'bob', carol: 'carol' });
  for (const dev of [maya1, maya2, bob, carol]) {
    const { hook } = dev;
    dev.told = '';
    dev.hook = async (...input) => {
      const answer = await hook(...input);
      dev.told += `${answer.json?.hookSpecificOutput?.additionalContext ?? ''}\n`;
      return answer;
    };
    await dev.hook('SessionStart');
  }
  const heard = (dev, what) => waitFor(async () => what.test(dev.told) || (await dev.hook('PostToolUse', { tool: 'Bash' }), what.test(dev.told)), { timeoutMs: 20_000, what: `${dev.clone} to hear ${what}` }).catch((error) => assert.fail(`${error.message}\n${dev.told}`));
  await board(bob, 3);

  for (const [file, from, his, hers] of [[CART, 'one()', 'one(7)', 'one(1)'], [LOGO, 'a', 'b', 'c'], [KEYS, 'a', 'b', 'c']]) {
    await change(bob, file, from, his);
    await sees(maya1, 'feat/bob', file);
    // The first is stopped, and goes through when it is sent again.
    for (let i = 0; i < 2; i++) await stopped(maya1, file, from, hers);
    await change(maya1, file, from, hers);
  }
  await heard(bob, /cart\.ts as you have it now would not merge with maya:feat\/maya1's unmerged version/);
  await heard(bob, /you and maya:feat\/maya1 both changed logo\.png/);
  await heard(bob, /maya:feat\/maya1's agent was told you are changing src\/\.env and is editing it anyway/);
  await maya2.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: `# Cart\n\nChange \`${CART}\`.\n` } });
  await heard(bob, /maya:feat\/maya2 plans to change src\/cart\.ts/);

  // The relay sends a note to a person: every checkout of hers gets it, and it says for which one it is.
  assert.match((await bob.coop('msg', 'send', 'maya:feat/maya1', 'keep one()')).stdout, /^coop: delivered to 2 online checkout\(s\) of maya\. /);
  for (const dev of [maya1, maya2]) await heard(dev, /note from bob, .* ago: "\(for feat\/maya1\) keep one\(\)"/);
  assert.match((await bob.coop('msg', 'send', 'maya', 'keep two()')).stdout, /^coop: delivered to 2 online checkout\(s\)\. /);
  await heard(maya2, /note from bob, .* ago: "keep two\(\)"/);

  await change(bob, 'src/other.ts', '1', '2');
  await sees(maya2, 'feat/bob', 'src/other.ts');
  assert.equal((await maya2.coop('adopt', 'src/other.ts', '--from', 'bob')).code, 0);
  await heard(bob, /maya:feat\/maya2 now builds on your .* merged before maya:feat\/maya2's .* about maya:feat\/maya2 only/);
  assert.match((await bob.coop('stack')).stdout, /^coop: maya:feat\/maya2's branch is built on your unmerged version of 1 file/);

  // And of what he took from her, to who takes it from him too.
  await change(maya1, 'src/more.ts', '1', '2');
  await sees(bob, 'feat/maya1', 'src/more.ts');
  assert.equal((await bob.coop('adopt', 'src/more.ts', '--from', 'maya:feat/maya1')).code, 0);
  await change(bob, 'src/more.ts', '1\n', '2\nexport const z = 1\n');
  await sees(carol, 'feat/bob', 'src/more.ts');
  assert.equal((await carol.coop('adopt', 'src/more.ts', '--from', 'bob')).code, 0);
  assert.match((await carol.coop('stack')).stdout, /Their branch is merged first, after maya:feat\/maya1's\. /);
  await change(maya1, 'src/more.ts', '1', '3');
  await heard(bob, /maya:feat\/maya1 changed src\/more\.ts after you built on it/);

  // She goes on to another branch there: what he took is still of the first, and a note for that one still finds her.
  await git(maya1.clone, 'commit', '-qam', 'done');
  await git(maya1.clone, 'checkout', '-q', '-b', 'feat/next', 'origin/main');
  // No agent did that: without this it is seen at the daemon's next look, up to 20 seconds later.
  await maya1.who();
  await waitFor(async () => (await carol.who()).peers.some((peer) => peer.branch === 'feat/next'), { timeoutMs: 20_000, what: "maya's new branch" });
  assert.match((await carol.coop('stack')).stdout, /Their branch is merged first, after maya:feat\/maya1's\. /);
  assert.match((await carol.coop('adopt', 'src/more.ts', '--from', 'bob')).stdout, /bob's branch is itself built on maya:feat\/maya1's unmerged work/);
  assert.match((await carol.coop('msg', 'send', 'maya:feat/maya1', 'keep three()')).stdout, /^coop: delivered to 2 online checkout\(s\) of maya\. /);
  await heard(maya2, /note from carol, .* ago: "\(for feat\/maya1\) keep three\(\)"/);
  assert.match((await carol.coop('msg', 'send', 'nobody:feat/x', 'hello')).stdout, /^coop: nobody matching "nobody:feat\/x" is online\. /);
});

test('the command in a stop works for a name with an apostrophe, and is not given for a file co-op never writes', posix, async (t) => {
  const { conor, bob } = await setup(t, { conor: "Conor O'Brien", bob: 'bob' });
  for (const dev of [conor, bob]) await dev.hook('SessionStart');
  await board(bob, 1);
  await change(conor, CI, 'ubuntu-latest', 'macos-latest');
  await change(conor, CART, 'one()', 'one(2)');
  await sees(bob, 'feat/conor', CI);
  await sees(bob, 'feat/conor', CART);

  const never = await stopped(bob, CI, 'ubuntu-latest', 'windows-latest');
  assert.match(never, /1 conflict added/);
  assert.doesNotMatch(never, /coop adopt/);

  const taken = await runIt(bob, await stopped(bob, CART, 'one()', 'one(7)'));
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(readFileSync(join(bob.clone, CART), 'utf8'), /^one\(2\)/);
});

test('a name nobody has and a lost connection are said, not passed off as an empty answer', async (t) => {
  const { relay, alice, bob } = await setup(t, { alice: 'alice', bob: 'bob' });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await board(bob, 1);
  for (const name of ['alise', 'alice:feat/other']) {
    const typo = await bob.coop('merge-check', '--from', name);
    assert.equal(typo.code, 1);
    assert.ok(typo.stderr.includes(`nobody called ${name} is on the board`), typo.stderr);
  }
  assert.equal((await bob.coop('merge-check', '--from', 'alice')).code, 0);
  const connected = await bob.coop('decisions');
  assert.equal(connected.stdout, 'No decisions recorded in this repository.\n');

  await bob.stop();
  await relay.stop();
  for (const args of [['plan'], ['decisions'], ['decisions', CART], ['msg', 'inbox'], ['graph', CART]]) {
    const { code, stdout } = await bob.coop(...args);
    assert.equal(code, 0, args.join(' '));
    assert.match(stdout, /^coop: NOT connected to ws:/, args.join(' '));
    assert.doesNotMatch(stdout, /Nobody has shared a plan|No decisions recorded|No notes/, args.join(' '));
  }
  const named = await bob.coop('plan', 'bob');
  assert.equal(named.code, 1);
  assert.match(named.stderr, /^coop: NOT connected to ws:/);
  assert.doesNotMatch(named.stderr + named.stdout, /no shared plan from "bob"/);
  assert.equal(JSON.parse((await bob.coop('decisions', '--json')).stdout).connected, false);
  const check = await bob.coop('merge-check');
  assert.equal(check.code, 1);
  assert.match(check.stderr, /not connected to the relay/);
  const json = await bob.coop('merge-check', '--json');
  assert.equal(json.code, 1);
  assert.match(JSON.parse(json.stdout).error, /not connected/);
});

test('what was cached before the connection was lost is still printed (#896)', async (t) => {
  const world = await makeWorld(FILES, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'which-token');
  const plans = join(world.dir, 'plans');
  mkdirSync(plans, { recursive: true });
  const alice = developer('alice', world.clones.alice, relay, 'which-token');
  const bob = developer('bob', world.clones.bob, relay, 'which-token', { COOP_PLANS_DIR: plans });
  t.after(async () => {
    for (const dev of [alice, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.some((p) => p.user === 'alice'), { what: 'bob to see alice' });
  for (const dev of [alice, bob]) assert.equal((await dev.coop('graph', CART)).code, 0);

  const file = join(plans, 'bob.md');
  writeFileSync(file, '# Cached plan\n\nTouch src/cart.ts.\n');
  await bob.hook('PostToolUse', { tool: 'Write', absoluteFile: file });
  assert.match((await bob.coop('plan')).stdout, /Cached plan/);
  const decided = await alice.coop('decide', CART, 'Keep cached decisions.');
  assert.equal(decided.code, 0, decided.stderr);
  await waitFor(async () => /Keep cached decisions/.test((await bob.coop('decisions')).stdout), { what: 'bob to see the decision' });
  assert.equal((await alice.coop('msg', 'send', 'bob', 'Cached note.')).code, 0);
  await waitFor(async () => /Cached note\./.test((await bob.coop('msg', 'inbox')).stdout), { what: 'bob to see the note' });

  await relay.stop();
  await waitFor(async () => (await bob.who()).connected === false, { what: 'bob to notice the lost connection' });
  for (const [args, cached] of [
    [['plan'], /Cached plan/],
    [['plan', 'bob'], /Cached plan/],
    [['decisions'], /Keep cached decisions/],
    [['decisions', CART], /Keep cached decisions/],
    [['msg', 'inbox'], /Cached note\./],
  ]) {
    const { code, stdout } = await bob.coop(...args);
    assert.equal(code, 0, args.join(' '));
    assert.match(stdout, /^coop: NOT connected to ws:/, args.join(' '));
    assert.match(stdout, cached, args.join(' '));
  }
});

test('with no relay configured, the read commands do not pass off an empty board (#896)', async (t) => {
  const world = await makeWorld(FILES, ['solo']);
  const solo = developer('solo', world.clones.solo, { url: '' }, '');
  t.after(async () => {
    await solo.stop();
    world.cleanup();
  });
  for (const args of [['plan'], ['decisions'], ['msg', 'inbox']]) {
    const { code, stdout } = await solo.coop(...args);
    assert.equal(code, 0, args.join(' '));
    assert.match(stdout, /^coop: no relay configured/, args.join(' '));
    assert.doesNotMatch(stdout, /Nobody has shared a plan|No decisions recorded|No notes/, args.join(' '));
  }
  const named = await solo.coop('plan', 'alice');
  assert.equal(named.code, 1);
  assert.match(named.stderr, /^coop: no relay configured/);
  assert.doesNotMatch(named.stderr + named.stdout, /no shared plan from "alice"/);
});

test('merge-check --from answers for that teammate, whatever another one changed (#874)', async (t) => {
  const { relay, alice, bob, carol } = await setup(t, { alice: 'alice', bob: 'bob', carol: 'carol' });
  for (const dev of [alice, bob, carol]) await dev.hook('SessionStart');
  await board(alice, 2);
  await change(carol, CART, 'one()', 'one(3)');
  await change(alice, CART, 'five()', 'five(1)');
  await sees(alice, 'feat/carol', CART);
  const check = async (from) => (await alice.coop('merge-check', CART, '--from', from)).stdout;
  const nothing = "coop: nothing to try: no checkout of bob's that is online has unmerged changes to the same files.\n";
  assert.match(await check('carol'), /with carol's unmerged version: merges cleanly/);
  assert.equal(await check('bob'), nothing);

  // Nor is he taken for her when her code is not shared.
  await carol.stop();
  await developer('carol', carol.clone, relay, 'which-token', { COOP_SHARE_CODE: 'false' }).hook('SessionStart');
  await waitFor(async () => /with carol's unmerged version: not tried \(carol has not switched on code sharing/.test(await check('carol')), { what: 'carol without code sharing' });
  assert.equal(await check('bob'), nothing);
});

test('coop plan says whose checkout a plan is from, when one person has two', async (t) => {
  const { maya1, maya2, cara, bob } = await setup(t, { maya1: 'maya', maya2: 'maya', cara: 'cara', bob: 'bob' });
  for (const [dev, title] of [[maya1, 'Round the total'], [maya2, 'Move the cart'], [cara, 'Print the cart'], [bob, 'Mine']]) {
    await dev.hook('SessionStart');
    await dev.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: `# ${title}\n\nChange \`${CART}\`.\n` } });
  }
  await board(bob, 3);
  await waitFor(async () => (await bob.who()).plans.length === 3, { what: 'three plans' });
  const plan = async (...args) => (await bob.coop('plan', ...args)).stdout;
  const list = await plan();
  assert.match(list, /^cara: "Print the cart"/m);
  assert.match(list, /^maya\b.*feat\/maya1.*"Round the total"/m);
  assert.match(list, /^maya\b.*feat\/maya2.*"Move the cart"/m);
  const both = await plan('maya');
  assert.match(both, /^maya\b.*feat\/maya1.*"Round the total"/m);
  assert.match(both, /^maya\b.*feat\/maya2.*"Move the cart"/m);
  const one = await plan('maya:feat/maya2');
  assert.match(one, /Move the cart/);
  assert.doesNotMatch(one, /Round the total/);
  assert.match(await plan('cara:feat/cara'), /^cara's plan, .*Print the cart/m);
});

test('maya goes on with her branch in another clone: what the first one has committed is not stopped for, nor built on', posix, async (t) => {
  const { maya1, maya2, bob } = await setup(t, { maya1: 'maya', maya2: 'maya', bob: 'bob' });
  await maya1.hook('SessionStart');
  await change(maya1, CART, 'five()', 'five(1)');
  await git(maya1.clone, 'commit', '-qam', 'five has a number');
  await git(maya2.clone, 'fetch', '-q', maya1.clone, 'feat/maya1');
  await git(maya2.clone, 'checkout', '-q', '-B', 'feat/maya1', 'FETCH_HEAD');
  for (const dev of [maya1, maya2, bob]) await dev.hook('SessionStart');
  await board(bob, 2);
  const commit = async (text) => {
    writeFileSync(join(maya2.clone, CART), text);
    await git(maya2.clone, 'commit', '-qam', 'and another');
    await maya2.hook('PostToolUse', { tool: 'Bash' });
    const head = (await git(maya2.clone, 'rev-parse', 'HEAD')).slice(0, 12);
    await waitFor(async () => (await bob.who()).peers.some((peer) => peer.commits?.[0] === head), { timeoutMs: 20_000, what: 'her next commit' });
  };

  // At the same commit the two are one.
  const shown = await bob.coop('show', CART, '--from', 'maya');
  assert.match(shown.stdout, /five\(1\)/, shown.stderr);

  await commit(FILES[CART]);
  assert.equal(await stopped(bob, CART, 'five()', 'five(7)'), '', 'her branch leaves that line alone by now');
  const none = await bob.coop('adopt', '--all', '--from', 'maya');
  assert.match(none.stderr, /maya has no unmerged change that can be taken/, none.stdout);
  assert.equal(readFileSync(join(bob.clone, CART), 'utf8'), FILES[CART]);

  await commit(FILES[CART].replace('five()', 'five(3)'));
  const stop = await stopped(bob, CART, 'five()', 'five(7)');
  assert.match(stop, /five\(3\)/);
  assert.doesNotMatch(stop, /five\(1\)/);

  // What the first clone has on its disk alone is in no commit of the other one.
  await change(maya1, 'src/other.ts', '1', '2');
  await sees(bob, 'feat/maya1', 'src/other.ts');
  assert.match(await stopped(bob, 'src/other.ts', '1', '3'), /x = 2/);
  await maya1.coop('stop');
  await board(bob, 1);
  await runIt(bob, stop);
  assert.match(readFileSync(join(bob.clone, CART), 'utf8'), /five\(3\)/);
});
