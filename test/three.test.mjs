// Building on a teammate's work with three developers (#13): a chain, and one branch on two others,
// each taken to real merges into main. What must never happen is a clean merge that loses someone's lines.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { LANDED, carries, landedScore, landedShare } from '../packages/daemon/src/stack.ts';
import { LIMITS, sanitizeCodeReply, sanitizeCodeRequest, sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'three-token';
const FLOW = 'src/flow.ts';
const HELP = 'src/help.ts';
const NOTE = 'src/note.ts';
const LIST = 'src/list.ts';
const FILES = {
  [FLOW]: 'export function flow() {\n  load()\n  check()\n  save()\n}\n',
  [HELP]: 'export const help = 1\n',
  [NOTE]: 'export const note = 1\n',
  [LIST]: 'export const list = [\n  first,\n  second,\n  third,\n  fourth,\n  fifth,\n]\n',
};
// Bob's part is most of the file: once it is on main, most of what alice made of it is there too, and her part is not.
const BOB = 'export function flow(options) {\n  openStore(options)\n  loadEverything(options)\n  checkEverything(options)\n  sortEverything(options)\n  saveEverything(options)\n  closeStore(options)\n}\n';
const ALICE = BOB.replace('  sortEverything(options)\n', '  sortEverything(options, byDate)\n  audit(options)\n');
const CAROL = ALICE.replace('  audit(options)\n', '  audit(options)\n  notify(options)\n');

async function setup(t) {
  const world = await makeWorld(FILES, ['alice', 'bob', 'carol']);
  const seed = join(world.dir, 'seed');
  await git(seed, 'config', 'user.name', 'Seed');
  await git(seed, 'config', 'user.email', 'seed@example.invalid');
  const relay = await startRelay(world.dir, TOKEN);
  const devs = {};
  t.after(async () => {
    for (const dev of Object.values(devs)) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const name of ['alice', 'bob', 'carol']) {
    devs[name] = developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' });
    await devs[name].hook('SessionStart');
  }
  await waitFor(async () => (await devs.alice.who()).peers.length === 2, { what: 'everyone on the board' });

  const read = (dev, file = FLOW) => readFileSync(join(dev.clone, file), 'utf8');
  const write = async (dev, file, content) => {
    writeFileSync(join(dev.clone, file), content);
    await dev.hook('PostToolUse', { tool: 'Write', file, toolInput: { content } });
    for (const other of Object.values(devs)) {
      if (other !== dev) await waitFor(async () => (await other.who()).peers.some((p) => p.user === dev.name && p.lights.some((l) => l.path === file)), { what: `${other.name} to see ${dev.name}'s ${file}` });
    }
  };
  const adopt = async (dev, ...args) => {
    const result = await dev.coop('adopt', ...args);
    assert.equal(result.code, 0, result.stderr);
    // Everyone's board says so before the test goes on.
    const from = args.at(-1);
    for (const other of Object.values(devs)) {
      if (other === dev) continue;
      await waitFor(async () => {
        const on = (await other.who()).peers.find((p) => p.user === dev.name)?.builtOn;
        return [on, ...(on?.also ?? [])].some((item) => item?.user === from);
      }, { what: `${other.name} to know ${dev.name} builds on ${from}` });
    }
    return result.stdout;
  };
  const commit = async (dev) => {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', dev.name);
  };
  /** Squashed into main, as most teams do; it must merge without a conflict. Everyone fetches, or only `who`. */
  const land = async (dev, who = Object.values(devs)) => {
    await git(dev.clone, 'push', '-q', '-f', 'origin', `HEAD:feat/${dev.name}`);
    await git(seed, 'fetch', '-q', 'origin');
    await git(seed, 'merge', '--squash', `origin/feat/${dev.name}`);
    await git(seed, 'commit', '-qm', `${dev.name} (squashed)`);
    await git(seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const other of who) await git(other.clone, 'fetch', '-q', 'origin');
  };
  const restack = async (dev, ...args) => {
    const result = await dev.coop('restack', ...args, '--json');
    return { code: result.code, ...JSON.parse(result.stdout) };
  };
  const onMain = (file = FLOW) => git(seed, 'show', `HEAD:${file}`);
  const stack = async (dev) => {
    const { builtOn, also } = JSON.parse((await dev.coop('stack', '--json')).stdout);
    return Object.fromEntries((builtOn ? [builtOn, ...also] : []).map((on) => [on.user, on.files.map((f) => f.path)]));
  };
  const own = async (dev) => (await dev.coop('diff')).stdout.split('\n').filter((line) => /^[+-](?![+-])/.test(line));
  return { ...devs, devs, world, relay, seed, read, write, adopt, commit, land, restack, onMain, stack, own };
}

/** Bob's change, alice's on top of it, carol's on top of hers. */
async function chain(t) {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, FLOW, BOB);
  await w.write(bob, HELP, 'export const help = 2\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, FLOW, ALICE);
  return { ...w, alice, bob, carol };
}

test('a chain lands bottom to top: each restack takes in what landed and keeps what has not', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;

  // Alice's checkout gives what she changed, and not the file of bob's she only has.
  const kept = await carol.coop('adopt', HELP, '--from', 'alice');
  assert.match(kept.stderr, /alice has no unmerged change to src\/help\.ts/);
  const said = await w.adopt(carol, '--all', '--from', 'alice');
  assert.match(said, /^alice's branch is itself built on bob's unmerged work, which is merged before it\. 1 file of it is not in your tree: coop adopt --all --from bob$/m);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW] });
  const rest = await w.adopt(carol, '--all', '--from', 'bob');
  assert.match(rest, /not taken: src\/flow\.ts \(is here inside alice's version, which is built on theirs: take it from alice\)/);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW], bob: [HELP] });
  assert.match((await carol.coop('stack')).stdout, /built on alice's unmerged work[\s\S]*Their branch is merged first, after bob's\. [\s\S]*^feat\/carol is built on bob's unmerged work/m);

  await w.write(carol, FLOW, CAROL);
  assert.deepEqual(await w.own(carol), ['+  notify(options)']);
  assert.deepEqual(await w.own(alice), ['-  sortEverything(options)', '+  sortEverything(options, byDate)', '+  audit(options)']);
  // Bob's version is inside both others: none of the three conflicts with another, and no agent is told so.
  for (const dev of [alice, bob, carol]) assert.doesNotMatch((await dev.coop('merge-check', FLOW)).stdout, /conflict/, dev.name);

  // A ring, through any number of branches, is refused, and nothing is written.
  const ring = await bob.coop('adopt', FLOW, '--from', 'carol');
  assert.equal(ring.code, 1);
  assert.match(ring.stderr, /carol's branch is built on your unmerged work/);
  assert.equal(w.read(bob), BOB);

  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);

  // Carol first, while alice's is not there: 60% of the file is on main, alice's lines are not, and they stay.
  const early = await w.restack(carol);
  assert.equal(early.status, 'done', early.error);
  assert.deepEqual(early.files.map((f) => [f.path, f.user, f.landed]), [[FLOW, 'alice', false], [HELP, 'bob', true]]);
  assert.equal(w.read(carol), CAROL);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW] });
  assert.deepEqual(await w.own(carol), ['+  notify(options)']);

  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), ALICE);
  assert.deepEqual(await w.stack(alice), {});
  await w.land(alice);
  assert.equal(await w.onMain(), ALICE);

  assert.equal((await w.restack(carol)).status, 'done');
  assert.deepEqual(await w.stack(carol), {});
  await w.land(carol);
  assert.equal(await w.onMain(), CAROL);
  assert.equal(await w.onMain(HELP), 'export const help = 2\n');
});

test('a chain where only the lowest landed: what waits for the middle one is left alone', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  // The measure alone would take alice's version for landed, and merging against it would remove her lines.
  assert.ok(landedScore(FILES[FLOW], ALICE, BOB) >= LANDED);
  const head = await git(carol.clone, 'rev-parse', 'HEAD');
  const waiting = await w.restack(carol);
  assert.equal(waiting.status, 'waiting');
  assert.equal(await git(carol.clone, 'rev-parse', 'HEAD'), head);
  // Nor does a hand-made merge of main make co-op forget whose lines those are.
  await run('git', ['merge', '-X', 'ours', '--no-edit', 'origin/main'], { cwd: carol.clone });
  assert.equal(w.read(carol), CAROL);
  assert.deepEqual(await w.stack(carol), { alice: [FLOW] });

  assert.equal((await w.restack(alice)).status, 'done');
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await w.onMain(), CAROL);
});

test('a file taken from a branch that is on a newer main: what main brought it is not taken for the teammate’s', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  for (const dev of [bob, alice]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  // Carol's branch is still where main was before bob.
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  await w.commit(carol);
  assert.equal((await w.restack(carol)).status, 'waiting');
  assert.equal(w.read(carol), CAROL);
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await w.onMain(), CAROL);
});

test('a chain that lands top first: everyone below takes it in', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(carol);
  // Alice went on meanwhile, next to carol's line.
  const later = ALICE.replace('  closeStore(options)\n', '  closeStore(options)\n  log(options)\n');
  await w.write(alice, FLOW, later);
  await w.commit(alice);
  assert.equal((await w.restack(alice)).status, 'done');
  const both = CAROL.replace('  closeStore(options)\n', '  closeStore(options)\n  log(options)\n');
  assert.equal(w.read(alice), both);
  assert.deepEqual(Object.keys(await w.stack(alice)).includes('bob'), true, "bob's other file is not on main yet");
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  // Alice's branch had all of bob's in it: his has nothing left to bring, and takes nothing away.
  assert.equal(await git(bob.clone, 'diff', 'origin/main', 'HEAD'), '');
  assert.equal(await w.onMain(), both);
  assert.equal(await w.onMain(HELP), 'export const help = 2\n');
});

test('the middle branch restacks while a third is on it: its own lines stay, and what it gave is remembered', async (t) => {
  const w = await chain(t);
  const { alice, bob, carol } = w;
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  await waitFor(async () => JSON.parse((await alice.coop('stack', '--json')).stdout).builders.length === 1, { what: 'alice to know' });
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), ALICE, 'her version, given to carol, is not taken for landed because bob’s part is');
  assert.equal(JSON.parse((await alice.coop('stack', '--json')).stdout).builders[0]?.user, 'carol');
  assert.doesNotMatch((await alice.coop('merge-check', FLOW, '--from', 'carol')).stdout, /conflict/);
});

test('a deletion in the middle of a chain is not undone by the branch on top', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, 'src/extra.ts', 'export const extra = true\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  await git(alice.clone, 'rm', '-qf', '--ignore-unmatch', 'src/extra.ts');
  await run('rm', ['-f', join(alice.clone, 'src/extra.ts')]);
  await w.write(alice, NOTE, 'export const note = 2\n');
  await waitFor(async () => (await carol.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === 'src/extra.ts')), { what: "alice's deletion" });
  await w.adopt(carol, '--all', '--from', 'alice');
  const again = await carol.coop('adopt', 'src/extra.ts', '--from', 'bob');
  assert.match(again.stderr, /is here inside alice's version/);
  assert.equal(existsSync(join(carol.clone, 'src/extra.ts')), false);
  await w.write(carol, LIST, FILES[LIST].replace('  third,\n', '  third,\n  carols,\n'));
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await git(w.seed, 'ls-tree', '--name-only', 'HEAD', 'src/extra.ts'), '');
  assert.equal(await w.onMain(NOTE), 'export const note = 2\n');
});

for (const order of [['bob', 'carol'], ['carol', 'bob']]) {
  test(`one branch on two teammates, landing ${order.join(' then ')}`, async (t) => {
    const w = await setup(t);
    const { alice, bob, carol } = w;
    await w.write(bob, FLOW, BOB);
    await w.write(carol, NOTE, 'export const note = 2\n// kept by carol\n');
    // Both change this one, on lines that merge.
    await w.write(bob, LIST, FILES[LIST].replace('  first,\n', '  first,\n  bobs,\n'));
    await w.write(carol, LIST, FILES[LIST].replace('  fifth,\n', '  fifth,\n  carols,\n'));
    await w.adopt(alice, '--all', '--from', 'bob');
    const second = await w.adopt(alice, '--all', '--from', 'carol');
    assert.match(second, /not taken: src\/list\.ts \(is here as bob's version, and one file is built on one teammate: once bob's branch is on main and you ran coop restack, take it again\)/);
    assert.match((await alice.coop('adopt', LIST, '--from', 'carol')).stderr, /src\/list\.ts is here as bob's version/);
    assert.deepEqual(await w.stack(alice), { bob: [FLOW, LIST], carol: [NOTE] });
    assert.deepEqual(await w.own(alice), []);
    assert.match((await carol.coop('who')).stdout, /^alice, .*, builds on bob's unmerged version of 2 files, builds on your unmerged version of 1 file/m);
    assert.match((await alice.coop('diff')).stdout, /without bob and carol's unmerged work it is built on \(3 files of theirs/);

    const mine = BOB.replace('  sortEverything(options)\n', '  sortEverything(options)\n  audit(options)\n');
    await w.write(alice, FLOW, mine);
    await w.write(alice, NOTE, 'export const note = 2\n// kept by carol\n// and alice\n');
    for (const dev of [bob, carol, alice]) await w.commit(dev);

    const devs = { bob, carol };
    await w.land(devs[order[0]]);
    // Said of everyone's work, `--landed` would take out what is not there: it needs a name.
    assert.match((await w.restack(alice, '--landed')).error, /say whose work landed in another shape: coop restack --landed bob \| carol/);
    const half = await w.restack(alice);
    assert.equal(half.status, 'done', half.error);
    assert.deepEqual(Object.keys(await w.stack(alice)), [order[1]]);
    assert.equal(w.read(alice), mine);
    assert.equal(w.read(alice, NOTE), 'export const note = 2\n// kept by carol\n// and alice\n');
    // What came with main is nobody's change here.
    assert.deepEqual((await w.own(alice)).filter((line) => /bobs|carols/.test(line)), []);

    await w.land(devs[order[1]]);
    const all = await w.restack(alice);
    assert.equal(all.status, 'done', all.error);
    assert.deepEqual(await w.stack(alice), {});
    await w.land(alice);
    assert.equal(await w.onMain(), mine);
    assert.equal(await w.onMain(NOTE), 'export const note = 2\n// kept by carol\n// and alice\n');
    assert.equal(await w.onMain(LIST), 'export const list = [\n  first,\n  bobs,\n  second,\n  third,\n  fourth,\n  fifth,\n  carols,\n]\n');
  });
}

test("a third developer's lines go on through a teammate only while their own checkout shares code", async (t) => {
  const w = await chain(t);
  const { alice, bob, carol, devs } = w;
  await bob.stop();
  devs.bob = developer('bob', bob.clone, w.relay, TOKEN, { COOP_SHARE_CODE: 'false' });
  await devs.bob.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'bob' && p.online && !p.code && p.lights.length), { what: 'bob to share no more' });
  const refused = await carol.coop('adopt', FLOW, '--from', 'alice');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /src\/flow\.ts: it has bob's unmerged work in it, and bob does not share code now/);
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
  assert.equal(sanitizeCodeRequest({ id: 'request-0001', path: 'a.ts', want: 'adopt', stack: true }).stack, true);
  const reply = { id: 'request-0001', ok: true, path: 'a.ts', text: 'x', stack: true, under: ['y'] };
  assert.deepEqual(sanitizeCodeReply(reply).under, ['y']);
  assert.equal(sanitizeCodeReply({ ...reply, under: ['y'.repeat(LIMITS.maxUnderBytes + 1)] }).ok, false);
  // Four deep: the version on top is there only when its own change is.
  assert.equal(landedShare(FILES[FLOW], [BOB, ALICE, CAROL], ALICE), 0);
  assert.equal(landedShare(FILES[FLOW], [BOB, ALICE], ALICE), 1);
  assert.equal(landedShare(FILES[FLOW], [BOB], ALICE) >= LANDED, true);
});

/** What an agent that finishes, reads or asks is told about FLOW: nothing of a version that is in its branch. */
async function assertQuiet(dev, from) {
  assert.match((await dev.coop('merge-check', FLOW, '--from', from)).stdout, /merges/);
  assert.equal((await dev.hook('Stop')).stdout, '', `${dev.name} is not held`);
  assert.doesNotMatch((await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).stdout, /not merge|conflict/);
}

test('a version that landed is not tried again after a restack, though its owner has not fetched; their newer changes are (#105)', async (t) => {
  const w = await chain(t);
  const { alice, bob } = w;
  for (const dev of [bob, alice]) await w.commit(dev);
  await w.land(bob, []);
  // Main moves on in the same file.
  const TOP = '// flow, for everyone\n';
  writeFileSync(join(w.seed, FLOW), TOP + BOB);
  await git(w.seed, 'commit', '-qam', 'a comment');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), TOP + ALICE);

  // Bob's checkout has not looked at itself since he committed: his commit counts all the same.
  await waitFor(async () => (await bob.coop('show', FLOW, '--from', 'alice')).stdout.includes(TOP), { what: "bob to see alice's restacked version" });
  const told = await bob.hook('PostToolUse', { tool: 'Write', file: FLOW, toolInput: { content: BOB } });
  assert.doesNotMatch(told.stdout, /not merge/);

  await assertQuiet(alice, 'bob');
  const read = await alice.hook('PreToolUse', { session: 'later', tool: 'Read', file: FLOW });
  assert.doesNotMatch(read.stdout, /does not include/);
  await w.write(alice, FLOW, `${TOP + ALICE}// alice's\n`);
  await assertQuiet(alice, 'bob');
  // Bob's checkout knows neither that main nor that alice's branch is no longer built on his.
  await assertQuiet(bob, 'alice');

  // Bob goes on, without fetching: elsewhere in the file, then on the line alice changed.
  const shown = async (text) => waitFor(async () => (await alice.coop('show', FLOW, '--from', 'bob')).stdout.includes(text), { what: `alice to see ${text}` });
  await w.write(bob, FLOW, BOB.replace('openStore(options)', 'openStore(options, now)'));
  await shown('options, now');
  await assertQuiet(alice, 'bob');
  await w.write(bob, FLOW, BOB.replace('sortEverything(options)', 'sortEverything(options, byName)'));
  await shown('byName');
  await waitFor(async () => /1 conflict/.test((await alice.coop('merge-check', FLOW)).stdout), { what: 'the new conflict' });
  assert.match((await alice.hook('Stop')).stdout, /flow\.ts/);
});

test('a branch that landed without ever being shared is not tried against one that has main in it, on either side (#105)', async (t) => {
  const w = await setup(t);
  const { bob, carol } = w;
  await w.write(bob, FLOW, BOB);
  await w.commit(bob);
  await w.land(bob, [carol]);
  await git(carol.clone, 'merge', '-q', 'origin/main');
  await w.write(carol, FLOW, ALICE);
  await assertQuiet(carol, 'bob');
  await assertQuiet(bob, 'carol');
});

test('what a commit made of a file is in a version only when the lines it added are', () => {
  assert.equal(carries(FILES[FLOW], BOB, ALICE), true);
  assert.equal(carries(FILES[FLOW], BOB, FILES[FLOW]), false);
  // Two rewrites of the same lines: both removed them, and neither has the other's.
  assert.equal(carries('one\ntwo\nthree\n', 'one\n', 'one\nmine\n'), false);
  assert.equal(carries('one\ntwo\nthree\nfour\n', 'one\nnew\n', 'one\nmine\n'), false);
  assert.equal(carries(null, BOB, ALICE), true);
  assert.equal(carries(BOB, null, null), true);
  assert.equal(carries(BOB, null, ALICE), false);
});
