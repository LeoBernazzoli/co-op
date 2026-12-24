// Whose code a command takes: one person's two checkouts, a name with an apostrophe, a file co-op
// never writes, and what the commands say without a connection or with a name nobody has (#213).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { COOP, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const CART = 'src/cart.ts';
const CI = '.github/workflows/ci.yml';
const FILES = { [CART]: 'one()\ntwo()\nthree()\nfour()\nfive()\n', 'src/other.ts': 'export const x = 1\n', [CI]: 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n' };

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
  for (const args of [['decisions'], ['msg', 'inbox'], ['graph', CART]]) {
    const { code, stdout } = await bob.coop(...args);
    assert.equal(code, 0);
    assert.match(stdout, /^coop: NOT connected to ws:/, args.join(' '));
  }
  assert.equal(JSON.parse((await bob.coop('decisions', '--json')).stdout).connected, false);
  const check = await bob.coop('merge-check');
  assert.equal(check.code, 1);
  assert.match(check.stderr, /not connected to the relay/);
  const json = await bob.coop('merge-check', '--json');
  assert.equal(json.code, 1);
  assert.match(JSON.parse(json.stdout).error, /not connected/);
});
