// Files too large to send whole, mostly lock files: what changed in them travels, and they are handled as small ones are (#144).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { pack, unpack } from '../packages/daemon/src/delta.ts';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { Relay } from '../packages/daemon/src/relay.ts';
import { snapshotHash } from '../packages/daemon/src/stack.ts';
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
    const ask = (message, waiting) => {
      const to = readFileSync(join(devs[0].clone, '.git/coop/client-id'), 'utf8').trim();
      it.send({ t: 'code-request', to, path: LOCK, symbol: '', want: 'text', ...message });
      return waitFor(() => replies.find((reply) => reply.id === message.id), { what: 'an answer', ...waiting });
    };
    return ask;
  };
  return { world, relay, link, ...Object.fromEntries(devs.map((dev) => [dev.name, dev])) };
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
  ]) assert.deepEqual(unpack(base, await pack(base, versions), LIMITS.maxLockBytes), versions);
  assert.ok((await pack(big, [yarnLock(['aaa', 'zzz'])])).length < 1000);
  for (const bad of ['', 'x', [], [[[5, 0, 'x']]], [[[1, 0, 'x'], [0, 1, '']]], [[[0, -1, '']]], [[[0, 1, null]]]]) {
    assert.throws(() => unpack('a\nb\n', typeof bad === 'string' ? bad : gzipSync(JSON.stringify(bad)).toString('base64'), LIMITS.maxLockBytes));
  }
  // Too much that arrives, and too much together with what was there.
  const packed = (text) => gzipSync(JSON.stringify([[[0, 0, text]]])).toString('base64');
  const two = await pack('', ['a\n', 'b\n']);
  assert.deepEqual(unpack('b', packed('a\n'), 100), ['a\nb']);
  assert.throws(() => unpack('', packed('x'.repeat(1001)), 1000), /larger than/);
  assert.throws(() => unpack('x'.repeat(400), packed('x'.repeat(400)), 799), /too large/);
  // More than any change to a lock file makes of the most that is sent, and more versions than were asked for.
  assert.throws(() => unpack('', packed('x\n'.repeat(LIMITS.maxLockBytes / 8)), LIMITS.maxLockBytes), /larger than/);
  assert.throws(() => unpack('', two, LIMITS.maxLockBytes, 1), /malformed/);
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
  assert.deepEqual(unpack(yarnLock(), answer.text, LIMITS.maxLockBytes), [yarnLock(['aaa'])]);
  // Checked out with CRLF, as on Windows: as git stores it, or every line would have changed.
  write(alice, LOCK, yarnLock(['aaa']).replaceAll('\n', '\r\n'));
  assert.deepEqual(unpack(yarnLock(), (await ask({ id: 'request-crlf', have: base })).text, LIMITS.maxLockBytes), [yarnLock(['aaa'])]);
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

test('of more large lock files than are kept at a time, the rest are said not to be compared; more than are taken at a time are refused', async (t) => {
  // 4 of these are within the 32 MB that are kept, and 7 are more than the 48 MB of one adoption.
  const rows = `${'y'.repeat(99)}\n`.repeat(72_000);
  const version = (first) => `${first}\n${rows}`;
  const paths = Array.from({ length: 7 }, (_, i) => `p${i}/${LOCK}`);
  const { alice, relay, link } = await setUp(t, Object.fromEntries(paths.map((path) => [path, version('main')])), ['alice']);
  const from = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const reply = { ok: true, base: from, text: await pack(version('main'), [version('hers')]), delta: { from, hash: snapshotHash(version('hers')) } };
  await link('olive', paths, () => reply);
  const adopt = await alice.coop('adopt', '--all', '--from', 'olive');
  assert.equal(adopt.code, 1, adopt.stdout);
  assert.match(adopt.stderr, /the files of olive are too large to take together: nothing was taken\. Take the ones you need by name/);
  assert.equal(read(alice, paths[0]), version('main'));

  for (const path of paths) write(alice, path, version('mine'));
  const count = async (dev) => {
    const { stdout } = await dev.coop('merge-check');
    return ['yarn.lock with olive\'s unmerged version: 1 conflict', "yarn.lock is too large to compare beside what else teammates changed)", 'merges cleanly'].map((words) => stdout.split(words).length - 1);
  };
  assert.deepEqual(await count(alice), [4, 3, 0]);
  assert.match((await alice.hook('Stop')).json?.reason ?? '', /you and olive both changed p\d\/yarn\.lock, and the two versions were not compared: theirs is too large\. It may conflict/);
  // Once the others were not used for a while, there is room for them.
  await alice.stop();
  const later = developer('alice', alice.clone, relay, TOKEN, { COOP_SHARE_CODE: 'true', COOP_TURN_MS: '1' });
  await waitFor(async () => (await later.who()).peers.length, { what: 'olive on the board again' });
  assert.deepEqual(await count(later), [7, 0, 0]);
});

test('a teammate who asks for a large file again and again does not hold up what another one asks for', async (t) => {
  const { alice, link } = await setUp(t, { [LOCK]: yarnLock() }, ['alice']);
  write(alice, LOCK, yarnLock(['zeta']));
  await waitFor(async () => (await alice.who()).own.length === 1, { what: 'her change' });
  const have = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const [olive, erin] = [await link('olive', []), await link('erin', [])];
  let answered = 0;
  // One after another, each after six git processes: the last waits for 39 others, which took a slow Windows more than the usual 20 seconds.
  const all = Array.from({ length: 40 }, (_, i) => olive({ id: `olive-asks-${i}`, have }, { timeoutMs: 120_000 }).then(() => answered++));
  await all[0];
  assert.equal((await erin({ id: 'erin-asks-once', have })).ok, true);
  assert.ok(answered < 20, `${answered} of olive's came first`);
  await Promise.all(all);
});

test('a source file over 1 MB is not taken from a teammate, however it is sent', async (t) => {
  const FILE = 'src/app.ts';
  const { alice, link } = await setUp(t, { [FILE]: 'first();\n' }, ['alice']);
  const from = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const rows = 'z();\n'.repeat(250_000);
  await link('olive', [FILE], () => ({ ok: true, base: from, text: gzipSync(JSON.stringify([[[0, 0, rows]]])).toString('base64'), delta: { from, hash: snapshotHash(`${rows}first();\n`) } }));
  const refused = await alice.coop('adopt', FILE, '--from', 'olive');
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /olive's src\/app\.ts is too large to be sent whole/);
  assert.equal(read(alice, FILE), 'first();\n');
});

test('a large source file that agents edit is tried, taken and merged by coop restack as a small one is; a bundle of that size stays out', async (t) => {
  const FILE = 'src/app.ts';
  // About 900 KB: 1 MB is the most for a file that is not a lock file.
  const app = Array.from({ length: 19_500 }, (_, i) => `export const n${i} = () => ${i}; // as it was\n`).join('');
  const BUNDLE = 'dist/app.js';
  const { world, alice, bob } = await setUp(t, { [FILE]: app, [BUNDLE]: app }, ['alice', 'bob']);
  const hers = 'n3000 = () => 3000; // as it was';
  const his = 'n3000 = () => 3; // by bob';
  write(bob, FILE, app.replace(hers, his));
  await bob.hook('PostToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: hers, new_string: his } });
  // Built on both sides, which conflicts.
  write(bob, BUNDLE, app.replace(hers, his));
  write(alice, BUNDLE, app.replace(hers, ''));
  await sees(alice, bob, FILE);
  const edit = async (from, to) => (await alice.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: from, new_string: to } })).json?.hookSpecificOutput ?? {};
  assert.match((await edit('n10 = () => 10;', 'n10 = () => 11;')).additionalContext, /A trial merge says this edit, as written, merges with their version/, 'another line of it');
  const { permissionDecisionReason: stop } = await edit(hers, 'n3000 = () => 9; // as it was');
  assert.match(stop, /would not merge with a teammate's unmerged version.*n3000 = \(\) => 3; \/\/ by bob.*coop adopt --all --from bob/s);

  write(alice, FILE, app.replace('n10 = () => 10;', 'n10 = () => 11;'));
  const adopt = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(adopt.code, 0, adopt.stderr);
  assert.match(adopt.stdout, /dist\/app\.js.*too large/);
  await git(alice.clone, 'checkout', '--quiet', BUNDLE);
  await git(bob.clone, 'checkout', '--quiet', BUNDLE);
  const both = app.replace('n10 = () => 10;', 'n10 = () => 11;').replace(hers, 'n3000 = () => 3 + 9; // by bob');
  assert.equal((await edit(his, 'n3000 = () => 3 + 9; // by bob')).permissionDecision, undefined, 'inside his line');
  write(alice, FILE, both);
  await commit(bob, 'HEAD:main');
  await commit(alice);
  await git(alice.clone, 'fetch', '--quiet');
  const restack = await alice.coop('restack');
  assert.equal(restack.code, 0, restack.stderr || restack.stdout);
  await git(alice.clone, 'push', '--quiet', 'origin', 'HEAD:main');
  await git(join(world.dir, 'seed'), 'pull', '--quiet');
  assert.equal(readFileSync(join(world.dir, 'seed', FILE), 'utf8'), both);
});

test('a large file that a build writes stays here after an edit of it that was stopped, refused or failed; one edited for real goes, also as a tool rewrote it', async (t) => {
  const bundle = (first) => `// built from ${first}\n${'// a line\n'.repeat(30_000)}`;
  const [STOPPED, REFUSED, EDITED] = ['dist/stopped.js', 'dist/refused.js', 'src/edited.js'];
  const { alice, bob } = await setUp(t, { [STOPPED]: bundle('main'), [REFUSED]: bundle('main'), [EDITED]: bundle('main') }, ['alice', 'bob']);
  const edit = (dev, event, file, by) => dev.hook(event, { tool: 'Edit', file, toolInput: { old_string: 'built from main', new_string: `built from ${by}` } });
  const given = async (file) => {
    await sees(bob, alice, file);
    return (await bob.coop('show', file, '--from', 'alice', '--diff')).stdout;
  };
  await edit(bob, 'PreToolUse', STOPPED, 'bob');
  write(bob, STOPPED, bundle('bob'));
  await edit(bob, 'PostToolUse', STOPPED, 'bob');
  await sees(alice, bob, STOPPED);

  const stop = await edit(alice, 'PreToolUse', STOPPED, 'alice');
  assert.equal(stop.json?.hookSpecificOutput?.permissionDecision, 'deny');
  // Let through by co-op: when the person refuses it, or it fails, no other hook runs.
  assert.equal((await edit(alice, 'PreToolUse', REFUSED, 'alice')).json?.hookSpecificOutput?.permissionDecision, undefined);
  for (const file of [STOPPED, REFUSED]) write(alice, file, bundle('a build'));
  await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'npm run build' } });
  for (const file of [STOPPED, REFUSED]) assert.equal(await given(file), '', file);
  assert.doesNotMatch(readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8'), /code: sent/);

  await edit(alice, 'PreToolUse', EDITED, 'alice');
  write(alice, EDITED, bundle('alice'));
  // Asked for when the edit is on disk, and its hook has not said so yet.
  await sees(bob, alice, EDITED);
  const early = given(EDITED);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await edit(alice, 'PostToolUse', EDITED, 'alice');
  assert.match(await early, /\+\/\/ built from alice/);
  write(alice, EDITED, bundle('alice, formatted'));
  await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'npm run format' } });
  assert.match(await given(EDITED), /\+\/\/ built from alice, formatted/);

  // The stopped edit, sent again as it was, goes through and counts.
  await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git checkout dist' } });
  assert.equal((await edit(alice, 'PreToolUse', STOPPED, 'alice')).json?.hookSpecificOutput?.permissionDecision, undefined);
  write(alice, STOPPED, bundle('alice'));
  await edit(alice, 'PostToolUse', STOPPED, 'alice');
  assert.match(await given(STOPPED), /\+\/\/ built from alice/);
});

test('a large file that the agent deleted, or whose edit Copilot says failed, is not one it edited: what a build writes there is not given', async (t) => {
  const bundle = (by) => `// built by ${by}\n${'// a line\n'.repeat(30_000)}`;
  const [DELETED, FAILED] = ['dist/deleted.js', 'dist/failed.js'];
  const { alice, bob } = await setUp(t, { [DELETED]: bundle('main'), [FAILED]: bundle('main') }, ['alice', 'bob']);
  const edit = { old_string: 'by main', new_string: 'by alice' };
  // Edited first, and then deleted: a deletion ends it.
  write(alice, DELETED, bundle('alice'));
  await alice.hook('PostToolUse', { tool: 'Edit', file: DELETED, toolInput: edit });
  await sees(bob, alice, DELETED);
  const given = async (file) => (await bob.coop('show', file, '--from', 'alice', '--diff')).stdout;
  assert.match(await given(DELETED), /\+\/\/ built by alice/);
  rmSync(join(alice.clone, DELETED));
  await alice.hook('PostToolUse', { tool: 'apply_patch', toolInput: { command: `*** Begin Patch\n*** Delete File: ${DELETED}\n*** End Patch` } });
  await alice.hook('PostToolUse', { tool: 'Edit', file: FAILED, toolInput: edit, extra: { tool_result: { result_type: 'failure' } } });
  for (const file of [DELETED, FAILED]) write(alice, file, bundle('a build'));
  await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'npm run build' } });
  await sees(bob, alice, FAILED);
  for (const file of [DELETED, FAILED]) assert.equal(await given(file), '', file);
});

test('a declaration of a large file is given whole up to 200 KB; a larger one is refused, and not logged as sent', async (t) => {
  const FILE = 'src/data.ts';
  const data = (first) => `export const SMALL = ['${first}', 'as on main'];\nexport const DATA = [\n  '${first}',\n${"  'a row',\n".repeat(25_000)}];\n`;
  const { alice, bob } = await setUp(t, { [FILE]: data('main') }, ['alice', 'bob']);
  write(alice, FILE, data('alice'));
  await alice.hook('PostToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: 'main', new_string: 'alice' } });
  await sees(bob, alice, FILE);
  assert.match((await bob.coop('show', `${FILE}#SMALL`, '--from', 'alice')).stdout, /'alice', 'as on main'/);
  assert.match((await bob.coop('show', `${FILE}#DATA`, '--from', 'alice')).stderr, /DATA in alice's src\/data\.ts is too large \(\d+ KB\)/);
  assert.deepEqual(readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8').match(/code: sent .*/g), [`code: sent ${FILE}#SMALL (symbol) to bob`]);
});

test('bun.lockb changed on both sides conflicts, and it is said with the way out; a source file over 1 MB is said not to be compared', async (t) => {
  const lockb = (byte) => Buffer.from([1, 0, 2, 0, byte]);
  const large = (first) => `export const first = ${first}\n${'// a line\n'.repeat(126_000)}`;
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
