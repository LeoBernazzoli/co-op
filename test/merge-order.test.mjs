// The order in which a team merges branches built on one another (#259): the rule, the line `coop who` prints,
// and real merges into main made in that order.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { mergeOrder } from '../packages/daemon/src/policy.ts';
import { Relay } from '../packages/daemon/src/relay.ts';
import { PROTOCOL_VERSION } from '../packages/protocol/src/index.ts';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';
import { ALICE, BOB, CAROL, FILES, FLOW, HELP, LIST, NOTE, setup } from './three.mjs';

const RULE = 'A branch built on another needs coop restack once that one is on main. Branches not named wait for nobody.';
const edit = (path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt: 1 });
const idOf = (user) => `client-${user.replace(/\W/g, '')}`;
/** A checkout that changed `<user>.ts`, built on that file of each of `on`. */
const at = (user, on = [], more = {}) => {
  const [first, ...also] = on.map((name) => ({ clientId: idOf(name), user: name, files: [{ path: `${name}.ts`, hash: 'a'.repeat(32) }] }));
  return { clientId: idOf(user), user, branch: `feat/${user}`, lights: [edit(`${user}.ts`)], ...(first ? { builtOn: { ...first, ...(also.length ? { also } : {}) } } : {}), ...more };
};
const names = (...checkouts) => mergeOrder(checkouts).map((turn) => turn.name);

test('a branch comes after all it is built on, whoever asks, and one that has to do with nobody is not named', () => {
  assert.deepEqual(mergeOrder([at('alice'), at('bob')]), []);
  const team = [at('alice', ['bob']), at('bob'), at('carol', ['alice', 'dave']), at('dave'), at('erin'), at('frank', ['carol'])];
  assert.deepEqual(mergeOrder(team), ['bob', 'dave', 'alice', 'carol', 'frank'].map((name) => ({ name })));
  assert.deepEqual(names(...team.reverse()), ['bob', 'dave', 'alice', 'carol', 'frank']);
  // Forty on top of each other, with the names the other way round.
  const many = Array.from({ length: 40 }, (_, i) => `dev${99 - i}`);
  assert.deepEqual(names(...many.map((name, i) => at(name, many.slice(Math.max(0, i - 2), i))).sort((a, b) => (a.user < b.user ? -1 : 1))), many);
});

test('of branches built on each other neither is first, and what is below or on top of them keeps its place', () => {
  assert.deepEqual(mergeOrder([at('alice', ['bob']), at('bob', ['alice'])]), [{ name: 'alice', ring: true }, { name: 'bob', ring: true }]);
  assert.deepEqual(mergeOrder([at('ann', ['bob']), at('bob', ['carol', 'zoe']), at('carol', ['dave']), at('dave', ['bob']), at('zoe')]), [
    { name: 'zoe' }, { name: 'bob', ring: true }, { name: 'carol', ring: true }, { name: 'dave', ring: true }, { name: 'ann' },
  ]);
});

test('work the board no longer shows is said to be merged perhaps: it landed, its owner is on another branch, or left', () => {
  const top = at('alice', ['bob']);
  assert.deepEqual(mergeOrder([top, at('bob', [], { online: false })]), [{ name: 'bob' }, { name: 'alice' }], 'away, with the work still on the board');
  const perhaps = [{ name: 'bob', unseen: true }, { name: 'alice' }];
  assert.deepEqual(mergeOrder([top]), perhaps, 'left');
  assert.deepEqual(mergeOrder([top, at('bob', [], { lights: [] })]), perhaps, 'landed');
  assert.deepEqual(mergeOrder([top, at('bob', [], { lights: [{ ...edit('bob.ts'), kind: 'intent' }] })]), perhaps, 'only planned again');
  // His next branch is not the one alice waits for, whatever that is built on.
  assert.deepEqual(mergeOrder([top, at('bob', ['dave'], { branch: 'feat/next', lights: [edit('next.ts')] }), at('dave')]), [
    { name: 'bob', unseen: true }, { name: 'dave' }, { name: 'alice' }, { name: 'bob:feat/next' },
  ]);
});

test('with the branch the work was taken from on the board, no other branch of its owner stands for it', () => {
  const alice = at('alice', ['bob']);
  const top = { ...alice, builtOn: { ...alice.builtOn, branch: 'feat/bob' } };
  // The same file is changed there, and it is built on somebody alice has nothing to do with.
  const next = at('bob', ['carol'], { branch: 'feat/next', lights: [edit('bob.ts')] });
  assert.deepEqual(mergeOrder([top, at('bob')]), [{ name: 'bob' }, { name: 'alice' }]);
  assert.deepEqual(mergeOrder([top, next, at('carol')]), [{ name: 'bob:feat/bob', unseen: true }, { name: 'carol' }, { name: 'alice' }, { name: 'bob:feat/next' }]);
  assert.deepEqual(mergeOrder([top]), [{ name: 'bob', unseen: true }, { name: 'alice' }], 'left');
  assert.deepEqual(mergeOrder([top, at('bob', [], { branch: 'feat/next' }), at('bob', [], { clientId: 'client-second' })]), [{ name: 'bob:feat/bob' }, { name: 'alice' }], 'in his other checkout now');
});

test('one person with several checkouts: by branch, and a branch that is in two of them once', () => {
  const second = { clientId: 'client-second', branch: 'feat/second' };
  assert.deepEqual(names(at('maya'), at('Maya', ['maya'], second)), ['maya:feat/maya', 'Maya:feat/second']);
  assert.deepEqual(names(at('maya'), at('maya', [], second), at('bob', ['maya'])), ['maya:feat/maya', 'bob']);
  assert.deepEqual(names(at('maya', ['bob']), at('maya', ['zoe'], { clientId: 'client-second' }), at('bob'), at('zoe', ['bob']), at('ann', ['maya'])), ['bob', 'zoe', 'maya', 'ann']);
  assert.deepEqual(mergeOrder([at('maya'), at('maya', ['maya'], { clientId: 'client-second' })]), [], 'one branch has no order');
});

test('coop who says it on one line, with a ring, a teammate who left and names of several words', async (t) => {
  const world = await makeWorld(FILES, ['alice']);
  const relay = await startRelay(world.dir, 'order-token');
  const alice = developer('alice', world.clones.alice, relay, 'order-token');
  const links = [];
  t.after(async () => {
    for (const link of links) link.stop();
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  const room = roomFor(await repoKey(alice.clone));
  const join = ({ clientId, user, ...presence }) => {
    const link = new Relay(relay.url, { t: 'hello', v: PROTOCOL_VERSION, room, token: 'order-token', clientId, user }, {
      log: () => {},
      onDown: () => {},
      onMessage: (message) => message.t === 'welcome' && link.send({ t: 'presence', what: '', version: 1, ...presence }),
    });
    links.push(link);
    link.start();
  };
  const seen = (size) => waitFor(async () => (await alice.who()).peers.filter((peer) => peer.lights.length).length === size, { what: `${size} teammates` });
  join(at('bob'));
  join(at("Conor O'Brien"));
  await seen(2);
  assert.doesNotMatch((await alice.coop('who')).stdout, /merge order/);
  assert.deepEqual(JSON.parse((await alice.coop('who', '--json')).stdout).mergeOrder, []);

  join(at('dave', ["Conor O'Brien", 'erin']));
  join(at('erin', ['dave', 'zoe']));
  await seen(4);
  const { stdout } = await alice.coop('who');
  assert.deepEqual(stdout.split('\n').filter((line) => /merge order/.test(line)), [
    `merge order: Conor O'Brien, zoe (if not merged yet), dave, erin. dave and erin are each built on a branch that is built on theirs: agree who goes first. ${RULE}`,
  ]);
  assert.deepEqual(JSON.parse((await alice.coop('who', '--json')).stdout).mergeOrder, [{ name: "Conor O'Brien" }, { name: 'zoe', unseen: true }, { name: 'dave', ring: true }, { name: 'erin', ring: true }]);

  // Without the relay nobody knows what the others are built on by now.
  await relay.stop();
  await waitFor(async () => !(await alice.who()).connected, { what: 'the lost connection' });
  assert.doesNotMatch((await alice.coop('who')).stdout, /merge order/);
});

test('with an older relay, which does not say what name the others see, one is `you` in the order', async (t) => {
  const world = await makeWorld(FILES, ['alice']);
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => relay.once('listening', resolve));
  relay.on('connection', (ws) => ws.once('message', (hello) => {
    const bob = at('bob', ['alice'], { what: '', version: 1, online: true, updatedAt: Date.now() });
    bob.builtOn.clientId = JSON.parse(String(hello)).clientId;
    ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), peers: [bob], plans: [], notes: [], decisions: [] }));
  }));
  const alice = developer('alice', world.clones.alice, { url: `ws://127.0.0.1:${relay.address().port}` }, 'order-token');
  t.after(async () => {
    await alice.stop();
    for (const ws of relay.clients) ws.terminate();
    relay.close();
    world.cleanup();
  });
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.length === 1, { what: 'bob on the board' });
  assert.match((await alice.coop('who')).stdout, /^merge order: you \(if not merged yet\), bob\. /m);
});

test('the owner starts another branch and changes the same file there: both sides still name the one that was built on', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const onBranch = async (name, order) => {
    await waitFor(async () => (await bob.who()) && (await alice.who()).peers.some((peer) => peer.branch === name && peer.lights.length), { what: `alice to see bob's ${name}` });
    for (const dev of [alice, bob]) assert.deepEqual((await dev.who()).mergeOrder, order, `${dev.name}, with bob on ${name}`);
  };
  // He begins on main, and makes the branch later. Teammates see its name in another form.
  await git(bob.clone, 'switch', '-qC', 'main', 'origin/main');
  await w.write(bob, FLOW, BOB);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, FLOW, ALICE);
  await onBranch('main', [{ name: 'bob' }, { name: 'alice' }]);
  await git(bob.clone, 'switch', '-qc', 'fix(flow)');
  await onBranch('fix-flow-', [{ name: 'bob' }, { name: 'alice' }]);
  await w.write(bob, HELP, 'export const help = 2\n');
  await w.adopt(alice, HELP, '--from', 'bob');
  await waitFor(async () => (await bob.who()).peers[0].builtOn.branch === 'fix-flow-', { what: 'the board to say which branch of his she took from last' });
  await onBranch('fix-flow-', [{ name: 'bob' }, { name: 'alice' }]);
  await w.commit(bob);
  await git(bob.clone, 'switch', '-qc', 'feat/next', 'origin/main');
  await w.write(bob, FLOW, FILES[FLOW].replace('load', 'loadNext'));
  await onBranch('feat/next', [{ name: 'bob:fix-flow-' }, { name: 'alice' }]);
  // It is on the board no more.
  await git(bob.clone, 'branch', '-q', '-D', 'fix(flow)');
  await onBranch('feat/next', [{ name: 'bob:fix-flow-', unseen: true }, { name: 'alice' }]);
});

test('five checkouts merged in the order coop who gives, with a restack where it says: every merge is clean and nothing is lost', async (t) => {
  const w = await setup(t, ['alice', 'bob', 'carol', 'dave', 'erin']);
  const { alice, bob, carol, dave, erin } = w;
  await w.write(bob, FLOW, BOB);
  await w.write(bob, HELP, 'export const help = 2\n');
  await w.write(dave, NOTE, 'export const note = 2\n// kept by dave\n');
  await w.write(erin, LIST, FILES[LIST].replace('  third,\n', '  third,\n  erins,\n'));
  assert.doesNotMatch((await erin.coop('who')).stdout, /merge order/);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, FLOW, ALICE);
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.adopt(carol, '--all', '--from', 'dave');
  await w.write(carol, FLOW, CAROL);
  await w.write(carol, NOTE, 'export const note = 2\n// kept by dave\n// and carol\n');
  for (const dev of [alice, bob, carol, dave, erin]) await w.commit(dev);
  // Away until the end: his branch is merged all the same.
  await dave.stop();
  await waitFor(async () => (await erin.who()).peers.some((peer) => peer.user === 'dave' && !peer.online), { what: 'dave to be away' });

  const line = async (dev) => (await dev.coop('who')).stdout.split('\n').filter((text) => /merge order/.test(text));
  for (const dev of [alice, bob, carol, erin]) assert.deepEqual(await line(dev), [`merge order: bob, dave, alice, carol. ${RULE}`], dev.name);

  const { mergeOrder: order, peers } = await erin.who();
  for (const { name } of order) {
    const dev = w.devs[name];
    if (peers.find((peer) => peer.user === name).builtOn) {
      // What the line warns of: as it is, git cannot merge it.
      assert.equal((await run('git', ['merge-tree', '--write-tree', 'origin/main', 'HEAD'], { cwd: dev.clone })).code, 1, `${name} before the restack`);
      const restacked = await w.restack(dev);
      assert.equal(restacked.status, 'done', restacked.error);
    }
    await w.land(dev); // fails when the merge is not clean
    if (dev !== bob) continue;
    await bob.who();
    await waitFor(async () => (await erin.who()).mergeOrder[0]?.unseen, { what: 'the board to show that bob has nothing unmerged' });
    assert.deepEqual(await line(erin), [`merge order: bob (if not merged yet), dave, alice, carol. ${RULE}`]);
  }
  await waitFor(async () => (await erin.who()).mergeOrder.length === 0, { what: 'nobody built on anybody' });
  await w.land(erin);
  assert.equal(await w.onMain(), CAROL);
  assert.equal(await w.onMain(HELP), 'export const help = 2\n');
  assert.equal(await w.onMain(NOTE), 'export const note = 2\n// kept by dave\n// and carol\n');
  assert.match(await w.onMain(LIST), /erins/);
  assert.equal(await git(carol.clone, 'diff', 'HEAD', 'origin/main', '--', FLOW, HELP, NOTE), '');
});
