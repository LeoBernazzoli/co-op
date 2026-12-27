// Lock files too large to send whole: what changed in them travels, and they are handled as small ones are (#144).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { pack, unpack } from '../packages/daemon/src/delta.ts';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { Relay } from '../packages/daemon/src/relay.ts';
import { LIMITS, PROTOCOL_VERSION, sanitizeCodeReply, sanitizeCodeRequest } from '../packages/protocol/src/index.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'token';
const LOCK = 'yarn.lock';
const entry = (name, version = '1.0.0') => `"${name}@^1.0.0":\n  version "${version}"\n  resolved "https://registry.yarnpkg.com/${name}/-/${name}-${version}.tgz"\n  integrity sha512-${createHash('sha512').update(name + version).digest('base64')}\n\n`;
/** About 290 KB; `extra` are packages more, `bumped` how many of its own are in another version. */
const yarnLock = (extra = [], bumped = 0) => {
  const own = Array.from({ length: 1400 }, (_, i) => [`m${String(i).padStart(4, '0')}`, i < bumped ? '1.1.0' : '1.0.0']);
  return [...own, ...extra.map((name) => [name])].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, version]) => entry(name, version)).join('');
};
const manifest = (...names) => `${JSON.stringify({ dependencies: Object.fromEntries(['m0000', ...names].sort().map((name) => [name, '^1.0.0'])) }, null, 2)}\n`;

async function setUp(t, files, names) {
  const world = await makeWorld(files, names);
  const relay = await startRelay(world.dir, TOKEN);
  const devs = names.map((name) => developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' }));
  const links = [];
  t.after(async () => {
    for (const link of links) link.stop();
    for (const dev of devs) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of devs) await dev.hook('SessionStart');
  /** Another checkout, as the relay sees it: `onRequest` answers for it. */
  const link = async (user, lights, onRequest = () => ({})) => {
    const replies = [];
    const room = roomFor(await repoKey(devs[0].clone));
    const it = new Relay(relay.url, { t: 'hello', v: PROTOCOL_VERSION, room, token: TOKEN, clientId: `client-${user}`, user }, {
      log: () => {},
      onDown: () => {},
      onMessage: (message) => {
        if (message.t === 'welcome') it.send({ t: 'presence', branch: `feat/${user}`, what: '', code: true, version: 1, lights: lights.map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt: 1 })) });
        if (message.t === 'code-request') it.send({ t: 'code-reply', to: message.from, id: message.id, path: message.path, symbol: '', status: 'modified', base: '', text: '', lines: null, truncated: false, ok: false, error: '', ...onRequest(message) });
        if (message.t === 'code-reply') replies.push(message);
      },
    });
    links.push(it);
    it.start();
    await waitFor(async () => (await devs[0].who()).peers.some((peer) => peer.user === user && peer.lights.length === lights.length), { what: `${user} on the board` });
    /** What the first of the developers answers. */
    const ask = (message) => {
      const to = readFileSync(join(devs[0].clone, '.git/coop/client-id'), 'utf8').trim();
      it.send({ t: 'code-request', to, path: LOCK, symbol: '', want: 'text', ...message });
      return waitFor(() => replies.find((reply) => reply.id === message.id), { what: 'an answer' });
    };
    return ask;
  };
  return { world, link, ...Object.fromEntries(devs.map((dev) => [dev.name, dev])) };
}

const write = (dev, file, text) => {
  for (let tries = 0; ; tries++) {
    try {
      return writeFileSync(join(dev.clone, file), text);
    } catch (error) {
      // Windows refuses to replace a large file while the daemon or git reads it.
      if (process.platform !== 'win32' || tries === 40) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
};
const read = (dev, file) => readFileSync(join(dev.clone, file), 'utf8');
const sees = async (dev, other, file) => {
  await other.who();
  await waitFor(async () => (await dev.who()).peers.some((peer) => peer.user === other.name && peer.lights.some((light) => light.path === file)), { what: `${other.name}'s ${file}` });
};
const commit = async (dev, ...push) => {
  await git(dev.clone, 'add', '-A');
  await git(dev.clone, 'commit', '--quiet', '-m', dev.name);
  if (push.length) await git(dev.clone, 'push', '--quiet', 'origin', ...push);
};

test('what changed in a file, and in the versions below it, gives the same texts back', async () => {
  const big = yarnLock();
  for (const [base, ...versions] of [
    [big, yarnLock(['aaa', 'zzz'])],
    [big, yarnLock(['aaa']), yarnLock(['aaa', 'zzz'], 3), big, ''],
    ['a\nb\nc', 'a\nb\nc\n', 'b\r\nc\n', '\0gone\n', 'x'],
    ['', 'new\nfile'],
    ['@@ -1 +1 @@\n', '@@ -1 +1 @@\n@@ -9,9 +9,9 @@\n', 'é\n@@ -9,9 +9,9 @@'],
  ]) assert.deepEqual(unpack(base, await pack(base, versions)), versions);
  assert.ok((await pack(big, [yarnLock(['aaa', 'zzz'])])).length < 1000);
  for (const bad of ['', 'x', [], [[[5, 0, 'x']]], [[[1, 0, 'x'], [0, 1, '']]], [[[0, -1, '']]], [[[0, 1, null]]]]) {
    assert.throws(() => unpack('a\nb\n', typeof bad === 'string' ? bad : gzipSync(JSON.stringify(bad)).toString('base64')));
  }
  assert.throws(() => unpack('', gzipSync(JSON.stringify([[[0, 0, 'x'.repeat(LIMITS.maxLockBytes)]]])).toString('base64')));
});

test('the wire: a delta and the commit asked with are kept, and only when they are well formed', () => {
  const request = { id: 'request-0001', path: LOCK, want: 'text' };
  assert.equal(sanitizeCodeRequest({ ...request, have: 'a'.repeat(40) }).have, 'a'.repeat(40));
  assert.equal('have' in sanitizeCodeRequest({ ...request, have: '--output=x' }), false);
  const delta = { from: 'a'.repeat(40), hash: 'b'.repeat(32) };
  assert.deepEqual(sanitizeCodeReply({ id: 'request-0001', ok: true, text: 'x', delta }).delta, delta);
  assert.equal('delta' in sanitizeCodeReply({ id: 'request-0001', ok: true, text: 'x', delta: { ...delta, from: 'HEAD' } }), false);
});

test('a large lock file on different mains: told, taken, and merged by coop restack', async (t) => {
  const { world, alice, bob } = await setUp(t, { 'package.json': manifest(), [LOCK]: yarnLock() }, ['alice', 'bob']);
  // Bob starts from a main that Alice has not fetched.
  write(bob, LOCK, yarnLock([], 2));
  await commit(bob, 'HEAD:main');
  await git(bob.clone, 'fetch', '--quiet');
  write(bob, 'package.json', manifest('bbb'));
  write(bob, LOCK, yarnLock(['bbb'], 2));
  write(alice, LOCK, yarnLock(['aaa']));
  await sees(alice, bob, LOCK);
  await sees(bob, alice, LOCK);
  // Each has a base for the other's: the older of the two mains.
  for (const [dev, other] of [[alice, 'bob'], [bob, 'alice']]) {
    const told = (await dev.hook('Stop')).json?.reason ?? '';
    assert.match(told, new RegExp(`yarn\\.lock would not merge with ${other}'s unmerged version\\. Do not edit it by hand\\. Now run \`coop adopt .*yarn\\.lock --from ${other}\``));
  }
  assert.match((await alice.coop('show', LOCK, '--from', 'bob')).stderr, /too large \(\d+ KB\)/, 'never printed whole');
  assert.match((await alice.coop('show', LOCK, '--from', 'bob', '--diff')).stdout, /\+"bbb@/);

  await commit(alice);
  await git(alice.clone, 'fetch', '--quiet');
  await git(alice.clone, 'reset', '--quiet', '--hard', 'origin/main');
  write(alice, LOCK, yarnLock(['aaa'], 2));
  await alice.who();
  const adopt = await alice.coop('adopt', 'package.json', LOCK, '--from', 'bob');
  assert.equal(adopt.code, 0, adopt.stderr);
  assert.match(adopt.stdout, /yarn\.lock: yours did not merge with theirs\. Run your package manager's install/);
  assert.equal(read(alice, LOCK), yarnLock(['bbb'], 2));
  // The install.
  write(alice, 'package.json', manifest('aaa', 'bbb'));
  write(alice, LOCK, yarnLock(['aaa', 'bbb'], 2));
  assert.equal((await alice.hook('Stop')).json, null, 'nothing more to say');

  // Bob's branch lands as a squash, on a main that moved again.
  await commit(bob);
  await git(bob.clone, 'push', '--quiet', 'origin', 'HEAD');
  await commit(alice);
  const main = join(world.dir, 'seed');
  await git(main, 'config', 'user.name', 'main');
  await git(main, 'config', 'user.email', 'main@example.invalid');
  await git(main, 'pull', '--quiet');
  writeFileSync(join(main, LOCK), yarnLock(['zzz'], 2));
  await git(main, 'commit', '--quiet', '-am', 'zzz');
  await git(main, 'merge', '--quiet', '--squash', 'origin/feat/bob');
  await git(main, 'commit', '--quiet', '-m', 'bob');
  await git(main, 'push', '--quiet', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '--quiet');
  const restack = await alice.coop('restack');
  assert.equal(restack.code, 0, restack.stderr || restack.stdout);
  assert.equal(read(alice, LOCK), yarnLock(['aaa', 'bbb', 'zzz'], 2));
  assert.equal(read(alice, 'package.json'), manifest('aaa', 'bbb'));
  assert.equal((await alice.hook('Stop')).json, null, "bob's work is on her main: his old branch is no conflict");
});

test('a large lock file built on one that is built on another', async (t) => {
  const { alice, bob, carol } = await setUp(t, { 'package.json': manifest(), [LOCK]: yarnLock() }, ['alice', 'bob', 'carol']);
  write(carol, LOCK, yarnLock(['ccc']));
  await sees(bob, carol, LOCK);
  assert.equal((await bob.coop('adopt', LOCK, '--from', 'carol')).code, 0);
  write(bob, LOCK, yarnLock(['bbb', 'ccc']));
  await sees(alice, bob, LOCK);
  const adopt = await alice.coop('adopt', LOCK, '--from', 'bob');
  assert.equal(adopt.code, 0, adopt.stderr);
  assert.equal(read(alice, LOCK), yarnLock(['bbb', 'ccc']));
  const stack = JSON.parse(readFileSync(join(alice.clone, '.git/coop/stack.json'), 'utf8')).branches['feat/alice'].adopted;
  assert.equal(stack[0].under.length, 1);
  assert.equal(readFileSync(join(alice.clone, '.git/coop/snapshots', stack[0].under[0]), 'utf8'), yarnLock(['ccc']));
});

test('a checkout or a relay from before it gets the old refusal; one that changed too much is said not to be compared', async (t) => {
  const { alice, link } = await setUp(t, { 'package.json': manifest(), [LOCK]: yarnLock() }, ['alice']);
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  write(alice, LOCK, yarnLock(['aaa']));
  await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'yarn' } });
  let have;
  const ask = await link('olive', [LOCK], (message) => {
    have = message.have;
    return { error: "olive's yarn.lock is too large (290 KB)" };
  });
  const said = (await alice.hook('Stop')).json?.reason ?? '';
  assert.match(said, /you and olive both changed yarn\.lock, and the two versions were not compared: theirs is too large\. It may conflict at the merge\. Do not merge it by hand: whoever merges second/);
  assert.equal(have, base);
  assert.equal((await alice.hook('Stop')).json, null, 'said once');

  const refused = await ask({ id: 'request-old1' });
  assert.deepEqual([refused.ok, refused.text], [false, '']);
  assert.match(refused.error, /^alice's yarn\.lock is too large \(\d+ KB\)$/);
  const answer = await ask({ id: 'request-new1', have: base });
  assert.ok(answer.ok && answer.text.length < 1000, answer.error);
  assert.deepEqual(unpack(yarnLock(), answer.text), [yarnLock(['aaa'])]);
  // Checked out with CRLF, as on Windows: as git stores it, or every line would have changed.
  write(alice, LOCK, yarnLock(['aaa']).replaceAll('\n', '\r\n'));
  assert.deepEqual(unpack(yarnLock(), (await ask({ id: 'request-crlf', have: base })).text), [yarnLock(['aaa'])]);
  // A commit nobody here knows: what changed since where this branch left main.
  assert.equal((await ask({ id: 'request-new2', have: 'f'.repeat(40) })).delta.from, base);

  write(alice, LOCK, Array.from({ length: 3000 }, (_, i) => entry(`other${i}`)).join(''));
  await alice.who();
  const much = await ask({ id: 'request-new3', have: base });
  assert.match(much.error, /too large \(\d+ KB\), and so is what changed in it$/);
});

test('a large lock file that is not what was sent once it is put together again is not taken', async (t) => {
  const { alice, link } = await setUp(t, { [LOCK]: yarnLock() }, ['alice']);
  const from = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const text = await pack(yarnLock(), [yarnLock(['bbb'])]);
  await link('olive', [LOCK], () => ({ ok: true, base: from, text, delta: { from, hash: 'b'.repeat(32) } }));
  const refused = await alice.coop('adopt', LOCK, '--from', 'olive');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /what changed in it does not apply to main as this checkout knows it/);
  assert.equal(read(alice, LOCK), yarnLock());
});

test('bun.lockb changed on both sides conflicts, and it is said with the way out; a large source file is said not to be compared', async (t) => {
  const lockb = (byte) => Buffer.from([1, 0, 2, 0, byte]);
  const large = (first) => `export const first = ${first}\n${'// a line\n'.repeat(30_000)}`;
  const { alice, bob } = await setUp(t, { 'bun.lockb': lockb(1), 'src/data.ts': large(1) }, ['alice', 'bob']);
  write(bob, 'src/data.ts', large(2));
  write(alice, 'src/data.ts', `${large(1)}// more\n`);
  await sees(alice, bob, 'src/data.ts');
  const edit = { tool: 'Edit', toolInput: { file_path: join(alice.clone, 'src/data.ts'), old_string: 'first = 1', new_string: 'first = 3' }, session: 'first' };
  const stop = (await alice.hook('PreToolUse', edit)).json.hookSpecificOutput.permissionDecisionReason;
  assert.match(stop, /^coop: stop before editing src\/data\.ts\. .*Prefer another part of your task first/s);
  assert.doesNotMatch(stop, /coop show/, 'it gives nothing of a file this large (#448)');
  const note = /you and bob both changed src\/data\.ts, and the two versions were not compared: your src\/data\.ts is too large \(\d+ KB\)\. git may find a conflict there/;
  const told = async () => JSON.stringify((await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).json ?? '');
  assert.equal((await alice.hook('Stop')).json, null, 'not worth another turn');
  assert.match(await told(), note);
  assert.doesNotMatch(await told(), note);

  write(bob, 'bun.lockb', lockb(2));
  write(alice, 'bun.lockb', lockb(3));
  await sees(alice, bob, 'bun.lockb');
  const reason = (await alice.hook('Stop')).json?.reason ?? '';
  assert.match(reason, /you and bob both changed bun\.lockb, a binary file: git cannot merge it, so it will conflict\. Do not merge it by hand: whoever merges second takes main's version of it and runs the package manager's install again/);
  assert.equal((await alice.hook('Stop')).json, null, 'said once');
  assert.match(JSON.stringify((await alice.hook('Stop', { session: 'later' })).json), /bun\.lockb, a binary file/, 'news to a later session');
});
