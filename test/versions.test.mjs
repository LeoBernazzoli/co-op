// The published 1.4.1 plugin beside this build, on this build's relay: what docs/guide.md
// promises in "Versions that work together". test/fixtures/v1.4.1 holds its two bundles as
// they are at the tag v1.4.1 (`git show v1.4.1:plugin/dist/coop.mjs | gzip -9n`), since CI has no tags.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { COOP, developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/flow.ts';
const ORIGINAL = 'export function flow() {\n  load()\n  check()\n  save()\n}\n';
const BOB = ORIGINAL.replace('  save()\n', '  saveAll()\n');
const ALICE = BOB.replace('  saveAll()\n', '  saveAll(options)\n');

function published(dir) {
  const dist = join(dir, 'v1.4.1');
  mkdirSync(dist);
  for (const name of ['coop.mjs', 'graph.mjs']) writeFileSync(join(dist, name), gunzipSync(readFileSync(new URL(`fixtures/v1.4.1/${name}.gz`, import.meta.url))));
  // The grammars are the same files as in 1.4.1.
  for (const name of readdirSync(dirname(COOP))) if (name.endsWith('.wasm')) copyFileSync(join(dirname(COOP), name), join(dist, name));
  return join(dist, 'coop.mjs');
}

const denied = (result) => (result.json?.hookSpecificOutput?.permissionDecision === 'deny' ? result.json.hookSpecificOutput.permissionDecisionReason : '');
const editing = (dev, session) => dev.hook('PreToolUse', { session, tool: 'Edit', file: FILE, toolInput: { old_string: '  save()\n', new_string: '  save(options)\n' } });

for (const older of ['alice', 'bob']) {
  test(`${older} on 1.4.1, the other on this build: seen, stopped, adopted, restacked`, async (t) => {
    const world = await makeWorld({ [FILE]: ORIGINAL }, ['alice', 'bob']);
    const relay = await startRelay(world.dir, 'versions-token');
    const old = published(world.dir);
    const as = (name, plugin) => developer(name, world.clones[name], relay, 'versions-token', { COOP_SHARE_CODE: 'true' }, plugin);
    const [alice, bob] = ['alice', 'bob'].map((name) => as(name, name === older ? old : COOP));
    t.after(async () => {
      for (const dev of [alice, bob]) await dev.stop();
      await relay.stop();
      world.cleanup();
    });
    for (const dev of [alice, bob]) await dev.hook('SessionStart');
    for (const dev of [alice, bob]) await waitFor(async () => (await dev.who()).peers.length === 1, { what: `${dev.name} to see the other` });
    assert.notEqual((await alice.who()).build, (await bob.who()).build, 'two builds are running');

    writeFileSync(join(bob.clone, FILE), BOB);
    await bob.hook('PostToolUse', { tool: 'Write', file: FILE, toolInput: { content: BOB } });
    await waitFor(async () => (await alice.who()).peers[0]?.lights.some((light) => light.path === FILE), { what: "bob's change" });
    assert.match(denied(await editing(alice)), /bob/);

    if (older === 'bob') {
      // A session that still runs 1.4.1 in a checkout whose daemon is this build's.
      const daemon = () => JSON.parse(readFileSync(join(alice.clone, '.git', 'coop', 'daemon.json'), 'utf8'));
      const before = daemon();
      assert.match(denied(await editing(as('alice', old), 'older-session')), /bob/);
      assert.deepEqual(daemon(), before, 'the same daemon answered');
      // `coop show` and `coop adopt` agree on which files they never take, whoever is asked.
      writeFileSync(join(bob.clone, 'passwords.prod.txt'), 'not-a-real-password\n');
      await bob.hook('PostToolUse', { tool: 'Bash' });
      await waitFor(async () => (await alice.who()).peers[0]?.lights.some((light) => light.path === 'passwords.prod.txt'), { what: "bob's new file" });
      const shown = await alice.coop('show', 'passwords.prod.txt', '--from', 'bob');
      assert.match(shown.stderr, /passwords\.prod\.txt looks like it holds secrets: coop never sends it/);
      assert.equal(shown.stdout, '');
    }

    const adopted = await alice.coop('adopt', '--all', '--from', 'bob');
    assert.equal(adopted.code, 0, adopted.stderr);
    if (older === 'bob') assert.match(adopted.stdout, /not taken: passwords\.prod\.txt \(looks like it holds secrets/);
    assert.equal(readFileSync(join(alice.clone, FILE), 'utf8'), BOB);
    await waitFor(async () => (await bob.who()).peers[0]?.builtOn?.user === 'bob', { what: 'bob to know that alice builds on him' });
    writeFileSync(join(alice.clone, FILE), ALICE);
    await alice.hook('PostToolUse', { tool: 'Write', file: FILE, toolInput: { content: ALICE } });

    for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
    if (older === 'alice') {
      // He is on the next branch while that one waits (#314): to 1.4.1 it is a checkout like any other, and the one she built on.
      const said = async () => (await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).stdout + (await alice.hook('PreToolUse', { tool: 'Read', file: FILE })).stdout;
      await said();
      await git(bob.clone, 'push', '-q', 'origin', 'HEAD');
      await git(bob.clone, 'switch', '-qc', 'feat/next', 'origin/main');
      await waitFor(async () => (await bob.who()) && (await alice.who()).peers.length === 2, { what: 'both branches of bob' });
      assert.match((await alice.coop('merge-check')).stdout, /src\/flow\.ts with bob's unmerged version: merges cleanly/);
      assert.equal(await said(), '');
      // Up to one made from it and down again: 1.4.1 does not say which branch hers is built on, and his keeps the id she knows.
      const back = () => waitFor(async () => bob.who().then((board) => board.branch === 'feat/bob' && board), { what: 'bob to be back' });
      await git(bob.clone, 'switch', '-q', 'feat/bob');
      const { clientId } = await back();
      await git(bob.clone, 'switch', '-qc', 'feat/on-top');
      await git(bob.clone, 'commit', '-q', '--allow-empty', '-m', 'on top');
      await git(bob.clone, 'push', '-q', 'origin', 'HEAD');
      await waitFor(async () => (await bob.who()).branch === 'feat/on-top', { what: 'bob to be on the upper one' });
      await git(bob.clone, 'switch', '-q', 'feat/bob');
      assert.equal((await back()).clientId, clientId);
    }
    await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
    await git(alice.clone, 'fetch', '-q', 'origin');
    const restacked = await alice.coop('restack', '--json');
    assert.equal(restacked.code, 0, restacked.stderr || restacked.stdout);
    assert.equal(JSON.parse(restacked.stdout).status, 'done');
    assert.equal(await git(alice.clone, 'show', `HEAD:${FILE}`), ALICE);
    await git(alice.clone, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD');
  });
}

test('more than the 40 files that 1.4.1 reads are taken from it: it is not stopped at its own lines in the one changed since (#311)', async (t) => {
  const paths = Array.from({ length: 41 }, (_, i) => `src/f${10 + i}.ts`);
  const last = paths.at(-1);
  const world = await makeWorld(Object.fromEntries(paths.map((path) => [path, ORIGINAL])), ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'versions-token');
  const [alice, bob] = [['alice', published(world.dir)], ['bob', COOP]].map(([name, plugin]) => developer(name, world.clones[name], relay, 'versions-token', { COOP_SHARE_CODE: 'true' }, plugin));
  t.after(async () => {
    for (const dev of [alice, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  for (const path of paths) writeFileSync(join(alice.clone, path), BOB);
  await alice.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await bob.who()).peers[0]?.lights.length === paths.length, { what: "alice's changes" });
  const adopted = await bob.coop('adopt', '--all', '--from', 'alice');
  assert.equal(adopted.code, 0, adopted.stderr);
  writeFileSync(join(bob.clone, last), BOB.replace('flow()', 'flow(options)'));
  await bob.hook('PostToolUse', { tool: 'Edit', file: last });
  await waitFor(async () => (await alice.who()).peers[0]?.lights.some((light) => light.path === last), { what: "bob's change on top" });
  assert.equal((await alice.who()).peers[0].builtOn.files.length, 40);
  assert.equal(denied(await alice.hook('PreToolUse', { tool: 'Edit', file: last, toolInput: { old_string: 'saveAll()', new_string: 'saveAll(all)' } })), '');
});

test('a command of 1.4.1 on the daemon of this build: coop restack changes nothing and says why, and so does merge-check when it did not run', async (t) => {
  const world = await makeWorld({ [FILE]: ORIGINAL }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'versions-token');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'versions-token', { COOP_SHARE_CODE: 'true' }));
  const older = developer('alice', alice.clone, relay, 'versions-token', { COOP_SHARE_CODE: 'true' }, published(world.dir));
  t.after(async () => {
    for (const dev of [alice, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  writeFileSync(join(bob.clone, FILE), BOB);
  await bob.who();
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 1, { what: "bob's change" });
  assert.equal((await alice.coop('adopt', '--all', '--from', 'bob')).code, 0);
  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const { build } = await alice.who();
  const before = await git(alice.clone, 'rev-parse', 'HEAD');

  const refused = await older.coop('restack');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /this session's co-op is older than the background process: start a new session of your agent, then run coop restack\.\n$/);
  assert.equal(await git(alice.clone, 'rev-parse', 'HEAD'), before);
  assert.match((await older.coop('merge-check', '--from', 'carol')).stdout, /nothing to try: nobody called carol/);
  assert.equal((await alice.coop('restack')).code, 0);
  await relay.stop();
  await waitFor(async () => !(await alice.who()).connected, { what: 'the relay to be gone' });
  assert.match((await older.coop('merge-check')).stdout, /nothing to try: not connected to the relay/);
  assert.equal((await alice.who()).build, build, 'the same daemon answered');
});
