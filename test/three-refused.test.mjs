// Building on a teammate's work with three developers (#13): what is refused, rings and older versions included.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { LANDED, landedShare } from '../packages/daemon/src/stack.ts';
import { LIMITS, sanitizeCodeReply, sanitizeCodeRequest, sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';
import { developer, git, waitFor } from './helpers.mjs';
import { ALICE, BOB, CAROL, FILES, FLOW, HELP, NOTE, TOKEN, chain, setup } from './three.mjs';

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

/** A checkout that speaks the protocol by hand. */
async function byHand(w, presence, onRequest) {
  const db = new DatabaseSync(join(w.world.dir, 'relay.db'), { readOnly: true });
  const rows = db.prepare('SELECT room, client_id, user FROM presence').all();
  db.close();
  const id = (name) => rows.find((row) => row.user === name).client_id;
  const socket = new WebSocket(w.relay.url);
  const send = (message) => socket.send(JSON.stringify(message));
  const answers = [];
  await new Promise((resolve) => {
    socket.addEventListener('open', () => send({ t: 'hello', v: 1, room: rows[0].room, token: TOKEN, clientId: 'direct-client-0001', user: 'dana' }));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.t === 'welcome') resolve();
      if (message.t === 'code-reply') answers.push(message);
      if (message.t === 'code-request') onRequest(message, send, id);
    });
  });
  send({ t: 'presence', branch: 'feat/dana', what: '', code: true, version: 1, ...presence });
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

test('a teammate whose coop adopt was refused has not built on this branch: that is not said, and one may have (#357)', async (t) => {
  const { alice, bob, carol, write, adopt } = await setup(t);
  await write(bob, HELP, 'export const help = 2\n');
  await write(bob, NOTE, 'export const note = 2\n');
  await write(alice, HELP, 'export const help = 3\n');
  await adopt(carol, NOTE, '--from', 'bob');
  await write(carol, FLOW, BOB);
  const refused = await bob.coop('adopt', HELP, '--from', 'alice');
  assert.match(refused.stderr, /nothing was taken: your version of src\/help\.ts does not merge cleanly with alice's/);
  // Until alice's board has it that he takes nothing any more, he counts as building on her.
  await waitFor(async () => (await alice.who()).peers.every((peer) => !peer.taking), { what: 'the end of his adopt' });

  for (const [args, says] of [[[NOTE, '--from', 'bob'], /bob may just have taken work from you\. Two branches/], [[FLOW, '--from', 'carol'], /bob may just have taken work from you, and carol's branch is built on theirs\. Two branches/]]) {
    const back = await alice.coop('adopt', ...args);
    assert.equal(back.code, 1);
    assert.match(back.stderr, says);
    assert.match(back.stderr, /are never built on each other: try again in a minute\. If you undid a change of yours to build on theirs, and it is still missing, make it again\./);
    assert.doesNotMatch(back.stderr, /is built on your unmerged work/);
  }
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
  assert.equal(sanitizeCodeReply({ ...reply, under: ['y'.repeat(LIMITS.maxUnderBytes + 1)] }).ok, false);
  // Four deep: the version on top is there only when its own change is.
  assert.equal(landedShare(FILES[FLOW], [BOB, ALICE, CAROL], ALICE), 0);
  assert.equal(landedShare(FILES[FLOW], [BOB, ALICE], ALICE), 1);
  assert.equal(landedShare(FILES[FLOW], [BOB], ALICE) >= LANDED, true);
});
