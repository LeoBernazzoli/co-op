// Adoption across different points on main. Both clones use the real plugin and a local relay.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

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
  assert.match(result.stderr, /Ask bob to update their branch from main/);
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
