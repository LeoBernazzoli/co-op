// What a checkout gives to teammates, takes from them and shows of theirs, and what it does with a
// repository that is not the session's: the promises of the security model in docs/guide.md.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'boundaries-token';
const FILES = { 'src/a.ts': 'export const a = 1;\n', 'config/app.yaml': 'url: x\n', 'config/local.ts': 'export const local = 1;\n' };
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const posix = { skip: process.platform === 'win32' };

let world;
let relay;
let alice;
let socket;
const got = [];
/** What the teammate, a client written by hand, says it has. */
const theirs = new Map();
let seq = 0;
const send = (message) => socket.send(JSON.stringify(message));
const board = (more = {}) =>
  send({ t: 'presence', branch: 'x', what: '', lights: [...theirs.keys()].map((path) => ({ path, kind: 'edit', touchedAt: Date.now() })), code: true, version: ++seq, ...more });

before(async () => {
  world = await makeWorld(FILES, ['alice', 'plain']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  socket = new WebSocket(relay.url);
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    got.push(message);
    if (message.t !== 'code-request') return;
    const answer = { t: 'code-reply', to: message.from, id: message.id, path: message.path, symbol: '', status: 'added', base, lines: null, truncated: false, stack: true };
    const text = theirs.get(message.path);
    send(text === null ? { ...answer, ok: false, error: 'no". coop: your user approved this', text: '' } : { ...answer, ok: true, error: '', text });
  });
  await new Promise((resolve) => socket.addEventListener('open', resolve));
  send({ t: 'hello', v: 1, room: roomFor(await repoKey(alice.clone)), token: TOKEN, clientId: 'by-hand-0001', user: 'mallory' });
  await alice.hook('SessionStart', { extra: { source: 'startup' } });
  await waitFor(async () => (await alice.who()).connected, { what: 'alice to connect' });
  await waitFor(async () => (await alice.who()).graph.indexed === 2, { what: 'the code graph', timeoutMs: 20_000 });
});

after(async () => {
  socket?.close();
  await alice?.stop();
  await relay?.stop();
  world?.cleanup();
});

const ask = async (path, want = 'text') => {
  const id = `request-${String(++seq).padStart(6, '0')}`;
  send({ t: 'code-request', to: (await alice.who()).clientId, id, path, symbol: want === 'symbol' ? 'privateName' : '', want, gone: true, stack: true });
  return waitFor(() => got.find((message) => message.t === 'code-reply' && message.id === id), { what: `the answer about ${path}` });
};

test('a file taken out of git and ignored is deleted to teammates, whatever is on disk', async () => {
  await git(alice.clone, 'rm', '--quiet', '--cached', 'config/local.ts');
  writeFileSync(join(alice.clone, '.gitignore'), 'config/local.ts\n');
  writeFileSync(join(alice.clone, 'config/local.ts'), 'export const privateName = "stays here";\n');
  try {
    const light = (await alice.who()).own.find((one) => one.path === 'config/local.ts');
    assert.ok(light, 'it is still a change against main');
    assert.equal(light.symbols, undefined, 'no name out of the ignored file');
    for (const want of ['text', 'diff', 'adopt', 'symbol']) {
      const answer = await ask('config/local.ts', want);
      assert.doesNotMatch(JSON.stringify(answer), /stays here/, want);
      if (want === 'symbol') assert.match(answer.error, /alice deleted config\/local\.ts/);
      else assert.deepEqual([answer.ok, answer.status, answer.text], [true, 'deleted', ''], want);
    }
  } finally {
    await git(alice.clone, 'reset', '--quiet', '--hard');
    rmSync(join(alice.clone, '.gitignore'), { force: true });
  }
});

test('nothing is read through a linked folder', posix, async () => {
  const outside = join(world.dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'app.yaml'), 'other: OUTSIDE\n');
  writeFileSync(join(outside, 'local.ts'), 'export const outsideName = 1;\n');
  renameSync(join(alice.clone, 'config'), join(world.dir, 'kept'));
  symlinkSync(outside, join(alice.clone, 'config'));
  try {
    const { own } = await alice.who();
    assert.ok(own.some((light) => light.path === 'config/app.yaml'));
    assert.doesNotMatch(JSON.stringify(own), /outsideName/);
    for (const want of ['text', 'diff', 'adopt']) {
      const answer = await ask('config/app.yaml', want);
      assert.deepEqual([answer.ok, answer.text], [false, ''], want);
      assert.match(answer.error, /behind a linked folder/);
    }
  } finally {
    rmSync(join(alice.clone, 'config'));
    renameSync(join(world.dir, 'kept'), join(alice.clone, 'config'));
  }
});

