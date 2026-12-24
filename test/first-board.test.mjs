// The call that starts the daemon comes before the relay's board (#201): an edit or `coop adopt` waits for it, for a moment and only then.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/a.ts';
const TEXT = 'export const a = 1;\nexport const b = 1;\nexport const c = 1;\n';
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

async function start(t, port, delay, slow = 0) {
  const world = await makeWorld({ [FILE]: TEXT }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const env = { COOP_SHARE_CODE: 'true' };
  const bob = developer('bob', world.clones.bob, relay, 'tok', env);
  // As on a slow machine: each git takes that much longer.
  const bin = join(world.dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nsleep ${slow}\nPATH="\${PATH#*:}" exec git "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const alice = developer('alice', world.clones.alice, await proxy(t, port ?? relay.port, delay), 'tok', { ...env, ...(slow ? { PATH: `${bin}:${process.env.PATH}` } : {}) });
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  await bob.hook('SessionStart');
  writeFileSync(join(bob.clone, FILE), TEXT.replace('const a = 1;', 'const a = 2;'));
  await waitFor(async () => (await bob.who()).connected && (await bob.who()).own.length === 1, { what: 'bob on the board' });
  return { alice, bob };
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
  const { alice } = await start(t, 0, 0);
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
  // Two git calls in a row, at least, before the configuration is known.
  const { alice } = await start(t, undefined, 0, 5);
  const from = Date.now();
  assert.equal((await alice.hook('PreToolUse', EDIT)).json, null);
  assert.ok(Date.now() - from < 9_000, `${Date.now() - from} ms`);
});
