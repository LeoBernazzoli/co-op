// What is said about a note and a decision is so, and each is there once, also when the relay or the network is slow or goes away in the middle (#1061).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'once-token';
const NO_ANSWER = /^coop: the relay did not answer in time, and may have done it all the same: run the same command again in a moment, nothing is done twice$/m;

let world;
let relay;
let proxy;
let alice;
let bob;
/** The link of alice ends when the relay sends this, which does not arrive any more. */
let cutAt = null;

before(async () => {
  world = await makeWorld({ 'a.txt': 'a\n' }, ['alice', 'bob']);
  relay = await startRelay(world.dir, TOKEN);
  proxy = net.createServer((client) => {
    const upstream = net.connect(relay.port, '127.0.0.1');
    const end = () => [client, upstream].forEach((socket) => socket.destroy());
    for (const socket of [client, upstream]) socket.on('error', end).on('close', end);
    client.pipe(upstream);
    upstream.on('data', (chunk) => {
      if (!cutAt?.test(String(chunk))) return client.write(chunk);
      cutAt = null;
      end();
    });
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  alice = developer('alice', world.clones.alice, { url: `ws://127.0.0.1:${proxy.address().port}` }, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await connected(alice);
  await waitFor(async () => (await alice.who()).peers.length === 1, { what: 'alice to see bob' });
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  proxy?.close();
  await relay?.stop();
  world?.cleanup();
});

const connected = (dev) => waitFor(async () => (await dev.who()).connected, { what: `${dev.name} to be connected` });
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const times = (text, part) => text.split(part).length - 1;
const heard = async (dev, session) => context(await dev.hook('UserPromptSubmit', { session, prompt: 'go on' }));

test('while the relay waits for its database, the command waits for the relay', async () => {
  // It waits its turn: the relay may be writing just now.
  const other = new DatabaseSync(join(world.dir, 'relay.db'), { timeout: 5_000 });
  other.exec('BEGIN IMMEDIATE');
  // Less than the five seconds of the relay, more than a command used to wait.
  setTimeout(() => other.close(), 4_400);
  const decided = await alice.coop('decide', 'a.txt', 'kept in one file');
  assert.equal(decided.code, 0, decided.stderr);
  assert.match((await bob.coop('decisions')).stdout, /kept in one file/);
});

test('a note and a decision whose answer was lost are there once when the command is run again', async () => {
  for (const [answer, command, said] of [
    [/"t":"decided"/, ['decide', 'a.txt', 'never empty'], /^coop: recorded for a\.txt\./],
    [/"t":"sent"/, ['msg', 'send', 'bob', 'leave a.txt to me'], /^coop: delivered to 1 online checkout\(s\)/],
  ]) {
    cutAt = answer;
    const lost = await alice.coop(...command);
    assert.equal(lost.code, 1);
    assert.match(lost.stderr, NO_ANSWER);
    await connected(alice);
    await waitFor(async () => (await alice.who()).peers[0]?.online, { what: 'alice to see bob' });
    const again = await alice.coop(...command);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, said);
  }
  assert.equal(times((await bob.coop('decisions')).stdout, 'never empty'), 1);
  assert.equal(times(await heard(bob), 'leave a.txt to me'), 1);
  // Said again later, it is another note.
  assert.equal((await alice.coop('msg', 'send', 'bob', 'leave a.txt to me')).code, 0);
  await waitFor(async () => (await heard(bob)).includes('leave a.txt to me'), { what: 'the second note' });
});

test('a note that was read without a connection is not told again by the next daemon', async () => {
  assert.equal((await alice.coop('msg', 'send', 'bob', 'the build is red')).code, 0);
  await waitFor(async () => (await bob.who()).notes.some((note) => note.text === 'the build is red'), { what: 'the note' });
  await relay.stop();
  await waitFor(async () => !(await bob.who()).connected, { what: 'bob to lose the relay' });
  assert.match(await heard(bob, 'on-a-train'), /the build is red/);
  await bob.stop();
  assert.doesNotMatch(readFileSync(join(bob.clone, '.git', 'coop', 'memory.json'), 'utf8'), /the build is red/, 'its id is kept, not its text');

  relay = await startRelay(world.dir, TOKEN, { port: relay.port });
  await bob.hook('SessionStart', { session: 'at-the-office' });
  await connected(bob);
  assert.doesNotMatch(await heard(bob, 'at-the-office'), /the build is red/);
});
