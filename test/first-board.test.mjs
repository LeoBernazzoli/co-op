// The call that starts the daemon comes before the relay's board (#201): an edit or `coop adopt` waits for it, for a moment and only then.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/a.ts';
const TEXT = [...'abcdefghi'].map((name) => `export const ${name} = 1;\n`).join('');
const EDIT = { tool: 'Edit', file: FILE, toolInput: { old_string: 'const a = 1;', new_string: 'const a = 3;' } };

/** A TCP proxy where everything takes `delay` ms each way, or that takes connections and never says anything. */
async function proxy(t, port, delay) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client.on('error', () => {}));
    if (!port) return;
    const upstream = net.connect(port, '127.0.0.1');
    sockets.add(upstream.on('error', () => {}));
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.on('data', (chunk) => setTimeout(() => to.write(chunk), delay));
      from.on('close', () => setTimeout(() => to.destroy(), delay));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { url: `ws://127.0.0.1:${server.address().port}` };
}

async function start(t, port, delay, slow = 0, more = {}) {
  const world = await makeWorld({ [FILE]: TEXT }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const env = { COOP_SHARE_CODE: 'true' };
  const bob = developer('bob', world.clones.bob, relay, 'tok', env);
  // As on a slow machine: each git takes that much longer.
  const bin = join(world.dir, 'bin');
  mkdirSync(bin);
  const slowGit = (seconds, only = '') => writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *"${only}"*) sleep ${seconds};; esac\nPATH="\${PATH#*:}" exec git "$@"\n`);
  slowGit(slow);
  chmodSync(join(bin, 'git'), 0o755);
  const alice = developer('alice', world.clones.alice, await proxy(t, port ?? relay.port, delay), 'tok', { ...env, ...(slow ? { PATH: `${bin}:${process.env.PATH}` } : {}), ...more });
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  await bob.hook('SessionStart');
  writeFileSync(join(bob.clone, FILE), TEXT.replace('const a = 1;', 'const a = 2;'));
  await waitFor(async () => (await bob.who()).connected && (await bob.who()).own.length === 1, { what: 'bob on the board' });
  return { alice, bob, slowGit };
}

test('the first edit after the daemon starts is tried against a board that takes a moment to come', async (t) => {
  const { alice } = await start(t, undefined, 30);
  for (let i = 0; i < 3; i++) {
    const { json } = await alice.hook('PreToolUse', { ...EDIT, session: `s${i}` });
    assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny', `start ${i}`);
    await alice.stop();
  }
  const adopted = await alice.coop('adopt', FILE, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
});

test('a relay that never answers holds up the call that started the daemon, and no later one', async (t) => {
  const { alice } = await start(t, 0, 0, 0, { COOP_FIRST_BOARD_MS: '500' });
  assert.equal((await alice.hook('PreToolUse', EDIT)).json, null);
  const { port, secret } = JSON.parse(readFileSync(join(alice.clone, '.git/coop/daemon.json'), 'utf8'));
  const body = JSON.stringify({ session_id: 's', cwd: alice.clone, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(alice.clone, FILE), ...EDIT.toolInput } });
  const took = [];
  for (let i = 0; i < 3; i++) {
    const from = Date.now();
    assert.equal((await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', headers: { 'x-coop-secret': secret }, body })).status, 200);
    took.push(Date.now() - from);
  }
  assert.ok(Math.min(...took) < 200, `later calls took ${took} ms`);
  assert.match((await alice.coop('adopt', FILE, '--from', 'bob')).stderr, /not connected to the relay/);
});

test('what a daemon is asked before it has read its configuration waits for it: nothing is called switched off or not configured', { skip: process.platform === 'win32' }, async (t) => {
  const { alice } = await start(t, undefined, 30, 0.2);
  const { json } = await alice.hook('PreToolUse', EDIT);
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
  await alice.stop();
  assert.equal((await alice.coop('decisions')).stdout, 'No decisions recorded in this repository.\n');
  await alice.stop();
  const adopted = await alice.coop('adopt', FILE, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
});

test('an edit does not wait for a configuration longer than its hook has', { skip: process.platform === 'win32' }, async (t) => {
  // Two git calls in a row, at least, before the configuration is known: 10 seconds. The other tests let a trial take 8, here it is as for users.
  const { alice } = await start(t, undefined, 0, 5, { COOP_TRIAL_WAIT_MS: '1200' });
  const from = Date.now();
  assert.equal((await alice.hook('PreToolUse', EDIT)).json, null);
  assert.ok(Date.now() - from < 5_000, `${Date.now() - from} ms`);
});

test('before the first scan is over, a file built on a teammate\'s version is taken for that, and one that git has put back is not', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, slowGit } = await start(t, undefined, 0, 0.01);
  assert.equal((await alice.coop('adopt', FILE, '--from', 'bob')).code, 0);
  await alice.stop();
  // The scan that the edit starts does not end while this runs.
  slowGit(10, ' status ');
  const mine = TEXT.replace('const a = 1;', 'const a = 3;');
  const before = await alice.hook('PreToolUse', { ...EDIT, toolInput: { old_string: 'const a = 2;', new_string: 'const a = 3;' } });
  assert.equal(before.json?.hookSpecificOutput?.permissionDecision, undefined, before.stdout);
  writeFileSync(join(alice.clone, FILE), mine);
  const after = await alice.hook('PostToolUse', { tool: 'Write', file: FILE, toolInput: { content: mine } });
  assert.doesNotMatch(after.stdout, /would not merge/);
  const read = await alice.hook('PreToolUse', { tool: 'Read', file: FILE });
  assert.doesNotMatch(read.stdout, /not include their work/);
  await alice.stop();
  // Taken again, as bob went on: what git puts back is the file as it was before the first time.
  slowGit(0);
  writeFileSync(join(bob.clone, FILE), readFileSync(join(bob.clone, FILE), 'utf8').replace('const i = 1;', 'const i = 2;'));
  await bob.who();
  await waitFor(async () => /const i = 2;/.test((await alice.coop('adopt', FILE, '--from', 'bob'), readFileSync(join(alice.clone, FILE), 'utf8'))), { what: "bob's next version" });
  await alice.stop();
  slowGit(10, ' status ');
  await git(alice.clone, 'checkout', '--', FILE);
  const { json } = await alice.hook('PreToolUse', { ...EDIT, session: 'put back' });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('before the first scan is over, a file whose taken version came in with main is not taken for one built on it', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, slowGit } = await start(t, undefined, 0, 0.01);
  assert.equal((await alice.coop('adopt', FILE, '--from', 'bob')).code, 0);
  await alice.stop();
  const change = (dev, name) => writeFileSync(join(dev.clone, FILE), readFileSync(join(dev.clone, FILE), 'utf8').replace(`const ${name} = 1;`, `const ${name} = 2;`));
  change(bob, 'i');
  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
  await git(bob.clone, 'checkout', '-qb', 'feat/next');
  change(bob, 'e');
  await waitFor(async () => (await bob.who()).own[0]?.symbols?.join() === 'e', { what: "bob's next change" });
  slowGit(10, ' status ');
  const { json, stdout } = await alice.hook('PreToolUse', { ...EDIT, toolInput: { old_string: 'const i = 2;', new_string: 'const i = 3;' } });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, undefined, stdout);
});

test('a conflict that git found is told also when git never answers what more it is asked for (#425)', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, slowGit } = await start(t, undefined, 0, 0.01, { COOP_TRIAL_WAIT_MS: '4000' });
  const change = (names, to) => names.reduce((text, name) => text.replace(`const ${name} = 1;`, `const ${name} = ${to};`), TEXT).replace('e = 1', 'e = 5');
  writeFileSync(join(bob.clone, FILE), change(['a', 'c', 'i'], 2));
  writeFileSync(join(alice.clone, FILE), change(['c'], 3));
  await waitFor(async () => (await bob.who()).own[0]?.symbols?.length === 4 && (await alice.who()).peers[0]?.lights[0]?.symbols?.length === 4, { what: 'all of his changes on her board' });
  // How the two collide, then the second trial: only this long is waited for either. `a` is within three lines of the open conflict, `i` is not, and `e`, near it, both changed alike.
  for (const [held, names, said] of [[' --diff3 ', ['a', 'e', 'i'], /: 1 conflict added/], [' --theirs ', ['a', 'i'], /: 1 conflict added[^]*no placement of this edit merges/]]) {
    slowGit(10, held);
    const stops = await Promise.all(names.map((name) => alice.hook('PreToolUse', { ...EDIT, session: held + name, toolInput: { old_string: `const ${name} = ${name === 'e' ? 5 : 1};`, new_string: `const ${name} = 3;` } })));
    for (const { json, stdout } of stops) assert.match(json?.hookSpecificOutput?.permissionDecisionReason ?? stdout, said, held);
  }
});

test('a conflict is told also when git takes a second to say which files have a filter', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, slowGit } = await start(t, undefined, 0, 0.01);
  await alice.hook('SessionStart');
  await waitFor(async () => { const { peers, graph } = await alice.who(); return peers[0]?.lights.length === 1 && graph.indexed === 1; }, { what: "bob's change and the code graph" });
  // The trial of her change starts 400 ms after it is seen.
  slowGit(1, ' check-attr ');
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  await waitFor(async () => /would not merge with bob's/.test((await alice.hook('PostToolUse', { tool: 'Bash' })).json?.hookSpecificOutput?.additionalContext), { what: 'alice to hear of the conflict' });
});
