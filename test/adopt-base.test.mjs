// Adoption across different points on main. Both clones use the real plugin and a local relay.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';
import { FLOW, setup as three } from './three.mjs';

const FILE = 'flow.ts';
const ORIGINAL = 'prepare()\nvalidate()\nprocessData()\nfinish()\n';
const UPDATED = ORIGINAL.replace('prepare()', 'prepareV2()');
const read = (dev) => readFileSync(join(dev.clone, FILE), 'utf8');
const stack = async (dev) => JSON.parse((await dev.coop('stack', '--json')).stdout);
const adopt = (alice) => alice.coop('adopt', FILE, '--from', 'bob', '--json');

async function setup(t, ahead) {
  const world = await makeWorld({ [FILE]: ORIGINAL, 'obsolete.ts': 'old()\n' }, ['alice', 'bob']);
  const seed = join(world.dir, 'seed');
  const token = 'adoption-test';
  const devs = [];
  let relay;
  t.after(async () => {
    for (const dev of devs) await dev.stop();
    await relay?.stop();
    world.cleanup();
  });

  // Only one developer has fetched the newer version of main.
  await git(seed, 'config', 'user.name', 'Integrator');
  await git(seed, 'config', 'user.email', 'integrator@example.invalid');
  await git(seed, 'rm', '-q', 'obsolete.ts');
  writeFileSync(join(seed, FILE), UPDATED);
  await git(seed, 'commit', '-qam', 'update prepare on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(world.clones[ahead], 'fetch', '-q', 'origin');
  await git(world.clones[ahead], 'merge', '--ff-only', 'origin/main');

  relay = await startRelay(world.dir, token);
  for (const name of ['alice', 'bob']) {
    const dev = developer(name, world.clones[name], relay, token, { COOP_SHARE_CODE: 'true' });
    devs.push(dev);
    await dev.hook('SessionStart');
  }
  const [alice, bob] = devs;
  const publish = async (text) => {
    writeFileSync(join(bob.clone, FILE), text);
    await bob.hook('PostToolUse', { tool: 'Write', file: FILE, toolInput: { content: text } });
    await waitFor(async () => (await alice.who()).peers.some((peer) => peer.online && peer.lights.some((l) => l.path === FILE)), { what: 'bob’s change' });
  };
  return { alice, bob, seed, publish };
}

test('adopt keeps newer main lines through a second adoption and restack', async (t) => {
  const { alice, bob, seed, publish } = await setup(t, 'alice');
  await publish(ORIGINAL.replace('finish()', 'finishWithLog()'));
  const first = await adopt(alice);
  assert.equal(first.code, 0, first.stderr || first.stdout);
  assert.equal(read(alice), UPDATED.replace('finish()', 'finishWithLog()'));
  // Neither the upstream edit nor bob's edit belongs to alice.
  const taken = (await stack(alice)).builtOn.files[0];
  assert.equal(taken.changed, false);
  await waitFor(async () => (await stack(bob)).builders[0]?.files[0]?.hash === taken.hash, { what: 'bob to recognize the original snapshot' });
  await alice.stop();
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.online && peer.lights.length), { what: 'alice to reconnect' });
  assert.equal((await stack(alice)).builtOn.files[0].changed, false);

  const mine = UPDATED.replace('prepareV2()', 'prepareV2(options)');
  writeFileSync(join(alice.clone, FILE), mine.replace('finish()', 'finishWithLog()'));
  await publish(ORIGINAL.replace('finish()', 'finishWithMetrics()'));
  const again = await adopt(alice);
  assert.equal(again.code, 0, again.stderr || again.stdout);
  const expected = mine.replace('finish()', 'finishWithMetrics()');
  assert.equal(read(alice), expected);
  assert.equal((await stack(alice)).builtOn.files[0].changed, true);
  assert.equal(await git(alice.clone, 'diff', '--cached', '--name-only'), '');

  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:feat/bob');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '--no-edit', 'origin/feat/bob');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const result = await alice.coop('restack', '--json');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).status, 'done');
  assert.equal(await git(alice.clone, 'show', 'HEAD:' + FILE), expected);
  assert.equal((await stack(alice)).builtOn, null);
});

test('adopt refuses a peer edit to the very line that main changed', async (t) => {
  const { alice, publish } = await setup(t, 'alice');
  await publish(ORIGINAL.replace('prepare()', 'prepareOther()'));
  const result = await adopt(alice);
  assert.equal(result.code, 1, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).conflicts, [{ path: FILE, count: 1, upstream: true }]);
  assert.equal(read(alice), UPDATED);
  assert.equal((await stack(alice)).builtOn, null);
});

test('adopt leaves the whole batch untouched if main deleted a file the peer edited', async (t) => {
  const { alice, bob, publish } = await setup(t, 'alice');
  writeFileSync(join(bob.clone, 'obsolete.ts'), 'stillUsed()\n');
  await publish(ORIGINAL.replace('finish()', 'finishWithLog()'));
  await waitFor(async () => (await alice.who()).peers[0]?.lights.some((l) => l.path === 'obsolete.ts'));
  const result = await alice.coop('adopt', FILE, 'obsolete.ts', '--from', 'bob');
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /obsolete\.ts: 1 conflict/);
  assert.match(result.stderr, /\nTheir version conflicts with changes already on main\. Ask bob to update their branch from main and resolve the conflict before you try again\.\n$/);
  assert.doesNotMatch(result.stderr, /undo it/);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), '');
  assert.equal((await stack(alice)).builtOn, null);
});

test('adopt refuses an unknown peer base before writing and succeeds after fetch', async (t) => {
  const { alice, publish } = await setup(t, 'bob');
  const version = UPDATED.replace('finish()', 'finishWithLog()');
  await publish(version);
  const result = await adopt(alice);
  assert.equal(result.code, 1, result.stdout);
  assert.match(JSON.parse(result.stdout).error, /git fetch/);
  assert.equal(read(alice), ORIGINAL);
  assert.equal((await stack(alice)).builtOn, null);

  await git(alice.clone, 'fetch', '-q', 'origin');
  const after = await adopt(alice);
  assert.equal(after.code, 0, after.stderr || after.stdout);
  assert.equal(read(alice), version);
});

const [LOAD, SAVE, STORE, TAIL] = [['load', 'open()', 'read()'], ['save', 'open()', 'write()'], ['store', 'add()', 'commit()'], ['tail', 'last()', 'close()']].map(([name, ...body]) => `function ${name}() {\n  ${body.join('\n  ')}\n}\n\n`);
const TWICE = /src\/flow\.ts: main has part of their version already, and git puts that in twice, without a conflict\n.*Ask bob to update their branch from main, and to .*take out what git put in twice there/;

/** The first pull request of `who` is on main, which alice has. Their `later` work is without main: the function above the one that landed goes. */
async function landed(t, names, who, later = LOAD + STORE + TAIL) {
  const w = await three(t, names);
  const { alice, [who]: dev } = w;
  writeFileSync(join(w.seed, FLOW), LOAD + SAVE + TAIL);
  await git(w.seed, 'commit', '-qam', 'functions');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const name of names) await git(w[name].clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await w.write(dev, FLOW, LOAD + SAVE + STORE + TAIL);
  await w.commit(dev);
  await w.land(dev);
  await git(alice.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await w.write(dev, FLOW, later);
  await w.commit(dev);
  return w;
}

test('adopt refuses what git would put in twice because an earlier pull request brought it to main, and takes it once they merged main (#270)', async (t) => {
  const w = await landed(t, ['alice', 'bob'], 'bob');
  const { alice, bob } = w;

  const refused = await alice.coop('adopt', FLOW, '--from', 'bob');
  assert.equal(refused.code, 1, w.read(alice));
  assert.match(refused.stderr, TWICE);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), '');

  // What it asks for is true, and enough.
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  assert.equal(w.read(bob), LOAD + STORE + STORE + TAIL);
  await w.write(bob, FLOW, LOAD + STORE + TAIL);
  await w.commit(bob);
  await w.adopt(alice, FLOW, '--from', 'bob');
  assert.equal(w.read(alice), LOAD + STORE + TAIL);
});

test('a third person made a function like his beside it on main: git puts nothing in twice, and adopt takes his', async (t) => {
  const TAIL2 = TAIL.replace('last()', 'last(1)');
  const w = await landed(t, ['alice', 'bob'], 'bob', LOAD + SAVE + STORE + TAIL2);
  const PUSH = STORE.replace('store', 'push');
  writeFileSync(join(w.seed, FLOW), LOAD + PUSH + SAVE + STORE + TAIL);
  await git(w.seed, 'commit', '-qam', 'push');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(w.alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await w.adopt(w.alice, FLOW, '--from', 'bob');
  assert.equal(w.read(w.alice), LOAD + PUSH + SAVE + STORE + TAIL2);
});

test('the same for the version his is built on: carol took a function out, he put it back, and his own fits main', async (t) => {
  const w = await landed(t, ['alice', 'bob', 'carol'], 'carol');
  const { alice, bob } = w;
  await w.adopt(bob, FLOW, '--from', 'carol');
  await w.commit(bob);
  const his = LOAD + SAVE + STORE + TAIL.replace('last()', 'last(1)');
  await w.write(bob, FLOW, his);
  await w.commit(bob);

  const refused = await alice.coop('adopt', FLOW, '--from', 'bob');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, TWICE);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), '');

  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  assert.equal(w.read(bob), his);
  await w.adopt(alice, FLOW, '--from', 'bob');
  assert.equal(w.read(alice), his);
});
