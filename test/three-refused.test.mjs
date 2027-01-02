// Building on a teammate's work with three developers (#13): what is refused, rings and older versions included.
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { LANDED, landedShare } from '../packages/daemon/src/stack.ts';
import { LIMITS, sanitizeCodeReply, sanitizeCodeRequest, sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';
import { developer, git, waitFor } from './helpers.mjs';
import { ALICE, BOB, CAROL, FILES, FLOW, HELP, LIST, NOTE, TOKEN, TWO, chain, setup } from './three.mjs';

test("a third developer's lines go on through a teammate only while their own checkout shares code", async (t) => {
  const w = await chain(t);
  const { alice, bob, carol, devs } = w;
  await bob.stop();
  devs.bob = developer('bob', bob.clone, w.relay, TOKEN, { COOP_SHARE_CODE: 'false' });
  await devs.bob.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'bob' && p.online && !p.code && p.lights.length), { what: 'bob to share no more' });
  const refused = await carol.coop('adopt', FLOW, '--from', 'alice');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /src\/flow\.ts: alice's checkout says "it has bob's unmerged work in it, and bob does not share code now"/);
  assert.equal(w.read(carol), FILES[FLOW]);
});

/** A checkout that speaks the protocol by hand. Without `presence` it says nothing of itself. */
async function byHand(w, presence, onRequest, user = 'dana') {
  const db = new DatabaseSync(join(w.world.dir, 'relay.db'), { readOnly: true });
  const rows = db.prepare('SELECT room, client_id, user FROM presence').all();
  db.close();
  const id = (name) => rows.find((row) => row.user === name).client_id;
  const socket = new WebSocket(w.relay.url);
  const send = (message) => socket.send(JSON.stringify(message));
  const answers = [];
  await new Promise((resolve) => {
    socket.addEventListener('open', () => send({ t: 'hello', v: 1, room: rows[0].room, token: TOKEN, clientId: `direct-client-${user}`, user }));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.t === 'welcome') resolve();
      if (message.t === 'code-reply') answers.push(message);
      if (message.t === 'code-request') onRequest(message, send, id);
    });
  });
  if (presence) send({ t: 'presence', branch: `feat/${user}`, what: '', code: true, version: 1, ...presence });
  return { send, id, answers, close: () => socket.close() };
}

test('a ring that closes while a file is being taken is seen before anything is written, and an older co-op is never part of a longer stack', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const lights = [{ nodeId: NOTE, path: NOTE, kind: 'edit', areas: [], touchedAt: Date.now() }];
  let old = false;
  const dana = await byHand(w, { lights }, (request, send, id) => {
    // Dana starts to build on bob after alice asked her: the relay passes that on before her answer.
    if (!old) send({ t: 'presence', branch: 'feat/dana', what: '', code: true, version: 2, lights, taking: id('bob') });
    send({ t: 'code-reply', to: request.from, id: request.id, ok: true, error: '', path: NOTE, symbol: '', status: 'modified', base, text: 'export const note = 9\n', lines: null, truncated: false, ...(old ? {} : { stack: true }) });
  });
  t.after(() => dana.close());
  await w.write(alice, FLOW, BOB);
  await w.adopt(bob, '--all', '--from', 'alice');

  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'dana' && p.lights.length), { what: 'dana on the board' });
  const ring = await alice.coop('adopt', NOTE, '--from', 'dana');
  assert.equal(ring.code, 1);
  assert.match(ring.stderr, /dana's branch is built on your unmerged work, through bob's, so yours goes first/);
  assert.equal(w.read(alice, NOTE), FILES[NOTE]);

  // Dana's co-op is from before this: with one on top already there is no telling what it knows.
  old = true;
  dana.send({ t: 'presence', branch: 'feat/dana', what: '', code: true, version: 3, lights });
  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'dana' && !p.taking), { what: 'dana to have stopped' });
  const older = await bob.coop('adopt', NOTE, '--from', 'dana');
  assert.match(older.stderr, /this would build on more than one branch, and dana's co-op or the relay is too old for that/);
  assert.equal(w.read(bob, NOTE), FILES[NOTE]);
  // And one that asks as before gets the refusal it always got.
  await w.write(bob, FLOW, ALICE);
  dana.send({ t: 'code-request', to: dana.id('bob'), id: 'request-0001', path: FLOW, symbol: '', want: 'adopt', gone: true });
  const answer = await waitFor(() => dana.answers[0], { what: "bob's answer" });
  assert.match(answer.error, /bob's branch is itself built on alice's unmerged work: coop does not stack on a stack/);
  // On nobody yet, building on it alone works as it always did.
  await carol.coop('adopt', NOTE, '--from', 'dana').then((r) => assert.equal(r.code, 0, r.stderr));
});

test('adopt --all from a teammate who built on this branch at the same moment says whose goes first', async (t) => {
  const w = await setup(t, ['alice']);
  const { alice } = w;
  const lights = [{ nodeId: NOTE, path: NOTE, kind: 'edit', areas: [], touchedAt: Date.now() }];
  const dana = await byHand(w, { lights }, (request, send, id) => {
    // Hers was through when she got to alice's request.
    send({ t: 'presence', branch: 'feat/dana', what: '', code: true, version: 2, lights, builtOn: { clientId: id('alice'), user: 'alice', files: [{ path: FLOW, hash: 'a'.repeat(32) }] } });
    send({ t: 'code-reply', to: request.from, id: request.id, ok: false, error: "dana's branch is itself built on alice's unmerged work: coop does not stack on a stack", path: request.path, symbol: '', status: 'modified', base: '', text: '', lines: null, truncated: false });
  });
  t.after(() => dana.close());
  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'dana' && p.lights.length), { what: 'dana on the board' });
  const refused = await alice.coop('adopt', '--all', '--from', 'dana');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /dana's branch is built on your unmerged work, so yours goes first/);
  assert.doesNotMatch(refused.stderr, /no unmerged change/);
});

test('a teammate whose coop adopt took nothing is no reason to wait, whatever it failed for (#639)', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol, write, adopt } = w;
  await write(bob, HELP, 'export const help = 2\n');
  await write(bob, NOTE, 'export const note = 2\n');
  await write(alice, HELP, 'export const help = 3\n');
  await write(alice, FLOW, ALICE);
  await write(alice, 'src/blob.ts', 'export const blob = "\0"\n');
  await adopt(carol, NOTE, '--from', 'bob');
  await write(carol, LIST, TWO);
  chmodSync(join(bob.clone, FLOW), 0o444);

  // Each time one had the other's file, and could not use it. The other, asked next, is refused for the same reason and not for having given it.
  const clash = /nothing was taken: your version of src\/help\.ts does not merge cleanly/;
  for (const [files, why] of [[[HELP], clash], [[FLOW, 'src/blob.ts'], /src\/blob\.ts: alice's checkout says "alice's src\/blob\.ts is a binary file"/], [[FLOW], /could not write src[/\\]flow\.ts \(read-only file\)/]]) {
    for (const [dev, other, asked, says] of [[bob, alice, files, why], [alice, bob, [HELP], clash]]) {
      const refused = await dev.coop('adopt', ...asked, '--from', other.name);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, says);
      await waitFor(async () => (await other.who()).peers.every((peer) => !peer.taking), { what: `the end of ${dev.name}'s adopt` });
    }
  }
  // Through a third one it is no reason either.
  await adopt(alice, LIST, '--from', 'carol');
  await adopt(alice, NOTE, '--from', 'bob');
});

test('a teammate who was given a file may have taken it, unless their own checkout says that it did not (#357, #639)', async (t) => {
  const w = await setup(t, ['alice', 'carol']);
  const { alice, carol } = w;
  await w.write(alice, HELP, 'export const help = 3\n');
  await w.write(carol, FLOW, BOB);
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const lights = [{ nodeId: NOTE, path: NOTE, kind: 'edit', areas: [], touchedAt: Date.now() }];
  const answer = (request, send) => send({ t: 'code-reply', to: request.from, id: request.id, ok: true, error: '', path: NOTE, symbol: '', status: 'modified', base, text: 'export const note = 9\n', lines: null, truncated: false, stack: true });
  /** A teammate by hand, who has been given alice's file. `say` gives what they publish next, and waits until alice has it. */
  const given = async (user, until) => {
    const one = { user, hand: await byHand(w, { lights, version: 10 }, answer, user) };
    t.after(() => one.hand.close());
    one.sees = (what, is) => waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === user && is(peer)), { what: `${user} ${what}` });
    one.say = async (version, more) => {
      one.hand.send({ t: 'presence', branch: `feat/${user}`, what: '', code: true, lights, version, ...more });
      await one.sees(`at ${version}`, (peer) => peer.version === version);
    };
    one.ask = async (version, id, until) => {
      await one.say(version, { taking: one.hand.id('alice') });
      one.hand.send({ t: 'code-request', to: one.hand.id('alice'), id, path: HELP, symbol: '', want: 'adopt', gone: true, stack: true });
      if (until) await one.say(until);
      assert.equal((await waitFor(() => one.hand.answers.find((reply) => reply.id === id), { what: "alice's answer" })).ok, true);
    };
    await one.ask(11, 'request-0001', until);
    return one;
  };
  const waits = async (file, from, says) => {
    const refused = await alice.coop('adopt', file, '--from', from);
    assert.equal(refused.code, 1, `${from}: ${says}`);
    assert.match(refused.stderr, says);
    assert.match(refused.stderr, /are never built on each other: try again in a minute\. If you undid a change of yours to build on theirs, and it is still missing, make it again\./);
    assert.doesNotMatch(refused.stderr, /is built on your unmerged work/);
  };

  // Her link drops. The relay lets her in again with what it knows of her, and without `taking`: she has said nothing herself.
  const dana = await given('dana');
  await w.adopt(carol, NOTE, '--from', 'dana');
  dana.hand.close();
  await dana.sees('away', (peer) => !peer.online);
  dana.hand = await byHand(w, null, answer);
  await dana.sees('back', (peer) => peer.online && !peer.taking);
  await waits(NOTE, 'dana', /dana may just have taken work from you\. Two branches/);
  await waits(FLOW, 'carol', /dana may just have taken work from you, and carol's branch is built on theirs\. Two branches/);
  // Now she has: it was not taken.
  await dana.say(12);
  await w.adopt(alice, NOTE, '--from', 'dana');

  // Erin's co-op started again, and counts from the start: it may have written the file before it ended.
  const erin = await given('erin');
  for (const version of [1, 12]) await erin.say(version);
  await waits(NOTE, 'erin', /^coop: erin may just have taken work from you\. Two branches/);
  // On another branch: what was taken is on the one before.
  const frank = await given('frank');
  await frank.say(12, { branch: 'feat/other' });
  await waits(NOTE, 'frank', /^coop: frank may just have taken work from you\. Two branches/);
  // Taken, and off the board since. Another try that took nothing does not change that.
  const gina = await given('gina');
  await gina.say(12, { builtOn: { clientId: gina.hand.id('alice'), user: 'alice', files: [{ path: HELP, hash: 'a'.repeat(32) }] } });
  await gina.say(13);
  await waits(NOTE, 'gina', /^coop: gina may just have taken work from you\. Two branches/);
  await gina.ask(14, 'request-0002');
  await gina.say(15);
  await waits(NOTE, 'gina', /^coop: gina may just have taken work from you\. Two branches/);
  // He gave up before the answer came: it is of no use to him.
  await given('henry', 12);
  const other = await alice.coop('adopt', NOTE, '--from', 'henry');
  assert.match(other.stderr, /dana/);
  assert.doesNotMatch(other.stderr, /may just have taken/);
});

test("a teammate's base that moves, or a relay link that drops, while files are being taken: nothing is written", async (t) => {
  const w = await setup(t);
  const { alice } = w;
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  const newer = (await git(alice.clone, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'newer')).trim();
  const lights = [HELP, NOTE].map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt: Date.now() }));
  let dropped = false;
  const dana = await byHand(w, { lights }, (request, send) => {
    // The second file: the relay goes, with the first one taken already.
    if (dropped && request.path === NOTE) return w.relay.child.kill('SIGKILL');
    send({ t: 'code-reply', to: request.from, id: request.id, ok: true, error: '', path: request.path, symbol: '', status: 'modified', base: request.path === NOTE ? newer : base, text: 'export const theirs = 9\n', lines: null, truncated: false, stack: true });
  });
  t.after(() => dana.close());
  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'dana' && p.lights.length === 2), { what: 'dana on the board' });
  const refused = async (why) => {
    const result = await alice.coop('adopt', '--all', '--from', 'dana');
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, why);
    for (const file of [HELP, NOTE]) assert.equal(w.read(alice, file), FILES[file]);
  };
  await refused(/dana's base changed during adoption: try again/);
  dropped = true;
  await refused(/the relay link went down meanwhile: try again/);
});

test('three adopts at once never end in a ring', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(alice, FLOW, BOB);
  await w.write(bob, NOTE, 'export const note = 2\n');
  await w.write(carol, HELP, 'export const help = 3\n');
  for (let round = 0; round < 3; round++) {
    await Promise.all([alice.coop('adopt', NOTE, '--from', 'bob'), bob.coop('adopt', HELP, '--from', 'carol'), carol.coop('adopt', FLOW, '--from', 'alice')]);
  }
  const built = await Promise.all([alice, bob, carol].map(async (dev) => Object.keys(await w.stack(dev)).length));
  assert.ok(built.some((n) => n === 0), `someone builds on nobody: ${built}`);
});

test('what a longer stack adds to the protocol is clamped, and an older side sees only what it knows', () => {
  const on = (n) => ({ clientId: `client-000${n}`, user: `u${n}`, files: [{ path: 'a.ts', hash: 'a'.repeat(32) }] });
  const clean = sanitizePresenceUpdate({ lights: [], taking: 'client-0009', builtOn: { ...on(0), also: [{ ...on(1), also: [on(2)] }, 'junk', ...Array.from({ length: 20 }, () => on(3))] } });
  assert.equal(clean.taking, 'client-0009');
  assert.deepEqual(clean.builtOn.also[0], on(1));
  assert.ok(clean.builtOn.also.length < LIMITS.maxBuiltOn);
  assert.equal('taking' in sanitizePresenceUpdate({ lights: [], taking: 'no good' }), false);
  const paths = ['/tmp/x.ts', '../x.ts', 'src/../../x.ts', './x.ts', 'src//x.ts', 'src/x.ts'];
  assert.deepEqual(sanitizePresenceUpdate({ lights: paths.map((path) => ({ path })) }).lights.map((light) => light.path), ['src/x.ts']);
  assert.equal(sanitizeCodeRequest({ id: 'request-0001', path: 'a.ts', want: 'adopt', stack: true }).stack, true);
  const reply = { id: 'request-0001', ok: true, path: 'a.ts', text: 'x', stack: true, under: ['y'] };
  assert.deepEqual(sanitizeCodeReply(reply).under, ['y']);
  assert.deepEqual(sanitizeCodeReply({ ...reply, under: [123, null, { x: 1 }, 'y'] }).under, ['y']);
  assert.equal('under' in sanitizeCodeReply({ ...reply, under: [123, null, { x: 1 }] }), false);
  assert.equal(sanitizeCodeReply({ ...reply, under: ['y'.repeat(LIMITS.maxUnderBytes + 1)] }).ok, false);
  // Four deep: the version on top is there only when its own change is.
  assert.equal(landedShare(FILES[FLOW], [BOB, ALICE, CAROL], ALICE), 0);
  assert.equal(landedShare(FILES[FLOW], [BOB, ALICE], ALICE), 1);
  assert.equal(landedShare(FILES[FLOW], [BOB], ALICE) >= LANDED, true);
});
