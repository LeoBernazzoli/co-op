// A link to the relay that dies without a word (a network change, a laptop that slept): the
// checkout must notice and open it again, instead of believing it is connected while its
// edits reach nobody. Short liveness timings stand in for the real half minute.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { Relay } from '../packages/daemon/src/relay.ts';
import { PROTOCOL_VERSION } from '../packages/protocol/src/index.ts';
import { startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'liveness-token';
const QUICK = { pingAfterMs: 300, pongWithinMs: 1500, openWithinMs: 2000, welcomeWithinMs: 1000 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A TCP proxy that can go silent: nothing forwarded and nothing closed, as on a dead network. */
async function silentProxy(targetPort) {
  let silent = false;
  const pairs = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    const pair = { client, upstream };
    pairs.add(pair);
    client.on('data', (chunk) => !silent && upstream.writable && upstream.write(chunk));
    upstream.on('data', (chunk) => !silent && client.writable && client.write(chunk));
    const end = () => {
      if (silent) return; // a close is lost like any other packet
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) socket.on('error', end).on('close', end);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    silence: () => (silent = true),
    restore: () => {
      silent = false;
      for (const pair of pairs) if (pair.client.destroyed || pair.upstream.destroyed) {
        pair.client.destroy();
        pair.upstream.destroy();
        pairs.delete(pair);
      }
    },
    close: () => {
      for (const { client, upstream } of pairs) {
        client.destroy();
        upstream.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const hello = { t: 'hello', v: PROTOCOL_VERSION, room: 'b'.repeat(16), token: TOKEN, clientId: 'client-liveness', user: 'dana' };

let dir;
let relay;

before(async () => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-liveness-'));
  relay = await startRelay(dir, TOKEN);
});

after(async () => {
  await relay?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('a link that stops answering is dropped and opened again once the network is back', async () => {
  const proxy = await silentProxy(relay.port);
  const logged = [];
  let downs = 0;
  const link = new Relay(`ws://127.0.0.1:${proxy.port}`, hello, { onMessage() {}, onDown: () => downs++, log: (line) => logged.push(line) }, QUICK);
  link.start();
  try {
    await waitFor(() => link.connected, { what: 'the link to come up' });
    await sleep(3000);
    assert.equal(link.connected, true, 'a quiet link that answers its pings stays up');
    assert.equal(downs, 0);

    proxy.silence();
    await waitFor(() => !link.connected, { what: 'the silent link to be dropped', timeoutMs: 8000 });
    assert.equal(link.problem, 'it stopped answering: the network may have changed, or this machine slept');
    assert.equal(downs, 1, 'what was known about the teammates is dropped with it');
    assert.match(logged.join('\n'), /no answer to a ping, dropping the link/);

    proxy.restore();
    await waitFor(() => link.connected, { what: 'the link to come back', timeoutMs: 15_000 });
    assert.equal(link.problem, null);
  } finally {
    link.stop();
    await proxy.close();
  }
});

test('a clock that jumps, after a sleep or set back, opens the link again at once, with no problem to tell', async (t) => {
  const real = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => real() + ahead);
  const downs = [];
  const welcomes = [];
  const link = new Relay(relay.url, hello, { onMessage: (m) => m.t === 'welcome' && welcomes.push(m.now), onDown: () => downs.push(link.problem), log() {} }, QUICK);
  link.start();
  try {
    await waitFor(() => link.connected, { what: 'the link to come up' });
    for (const [i, hours] of [8, -24].entries()) {
      ahead = hours * 3_600_000;
      await waitFor(() => welcomes.length === i + 2 && link.connected, { what: `a new welcome, ${hours} hours off`, timeoutMs: 8000 });
    }
    assert.deepEqual(downs, [null, null]);
  } finally {
    link.stop();
  }
});

test('a host name that is not found is said as such', async () => {
  const link = new Relay('ws://no-such-host.invalid:7667', hello, { onMessage() {}, onDown() {}, log() {} }, QUICK);
  link.start();
  try {
    await waitFor(() => /^cannot reach it: this machine does not find its host name/.test(link.problem ?? ''), { what: 'the unknown host to be named' });
  } finally {
    link.stop();
  }
});

test('a host name the resolver cannot answer for is said as not found too (#1105)', async (t) => {
  // What a restricted network gives: EAI_AGAIN, not ENOTFOUND.
  t.mock.method(dns, 'lookup', (hostname, options, callback) => {
    if (typeof options === 'function') callback = options;
    process.nextTick(() => callback(Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN', syscall: 'getaddrinfo', hostname })));
  });
  const link = new Relay('ws://no-such-host.invalid:7667', hello, { onMessage() {}, onDown() {}, log() {} }, QUICK);
  link.start();
  try {
    await waitFor(() => /^cannot reach it: this machine does not find its host name/.test(link.problem ?? ''), { what: 'the unresolved host to be named' });
  } finally {
    link.stop();
  }
});

test('a link being opened over a network that swallows everything gives up, and is tried again', async () => {
  const proxy = await silentProxy(relay.port);
  proxy.silence();
  const link = new Relay(`ws://127.0.0.1:${proxy.port}`, hello, { onMessage() {}, onDown() {}, log() {} }, QUICK);
  link.start();
  try {
    await waitFor(() => link.problem?.startsWith('cannot reach it'), { what: 'the hanging handshake to be given up' });
    assert.equal(link.connected, false);
    proxy.restore();
    await waitFor(() => link.connected, { what: 'a later attempt to get through', timeoutMs: 8000 });
  } finally {
    link.stop();
    await proxy.close();
  }
});

test('a relay that says nothing after the handshake is given up, and tried again', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  let connections = 0;
  wss.on('connection', (ws) => {
    if (++connections > 1) ws.on('message', () => ws.send(JSON.stringify({ t: 'welcome', peers: [], plans: [], notes: [], decisions: [], now: Date.now() })));
  });
  const link = new Relay(`ws://127.0.0.1:${wss.address().port}`, hello, { onMessage() {}, onDown() {}, log() {} }, QUICK);
  link.start();
  try {
    await waitFor(() => link.problem?.startsWith('it stopped answering'), { what: 'the silent relay to be given up' });
    await waitFor(() => link.connected, { what: 'the next attempt to get in' });
    await sleep(1500);
    assert.deepEqual([link.connected, connections], [true, 2], 'the limit ends with the welcome');
  } finally {
    link.stop();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('a relay from before pings, which never answers them, is not taken for dead', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const seen = [];
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const message = JSON.parse(String(data));
      seen.push(message.t);
      // Like an older relay: a welcome to the hello, and no answer to a type it does not know.
      if (message.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', peers: [], plans: [], notes: [], decisions: [], now: Date.now() }));
    });
  });
  const link = new Relay(`ws://127.0.0.1:${wss.address().port}`, hello, { onMessage() {}, onDown() {}, log() {} }, QUICK);
  link.start();
  try {
    await waitFor(() => link.connected, { what: 'the link to come up' });
    await sleep(3000);
    assert.equal(link.connected, true);
    assert.deepEqual(seen, ['hello', 'ping'], 'asked once, at the start, and never again');
  } finally {
    link.stop();
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('a relay that is away is tried every 8 seconds at least, and one that refuses every half minute', async (t) => {
  const real = setTimeout;
  let waits = [];
  const [LIMIT, HANDSHAKE] = [99_000, 5_000];
  // Only the waits between two attempts are cut short, and written down.
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    const between = ms >= 500 && ms !== LIMIT && ms !== HANDSHAKE;
    if (between) waits.push(ms);
    return real(run, between ? 1 : ms, ...rest);
  });
  const tried = async (url, token) => {
    waits = [];
    const link = new Relay(url, { ...hello, token }, { onMessage() {}, onDown() {}, log() {} }, { ...QUICK, openWithinMs: LIMIT, welcomeWithinMs: LIMIT });
    link.start();
    while (waits.length < 8) await sleep(20);
    link.stop();
    return waits.slice(0, 8);
  };
  const gone = net.createServer();
  await new Promise((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const { port } = gone.address();
  await new Promise((resolve) => gone.close(resolve));
  assert.deepEqual(await tried(`ws://127.0.0.1:${port}`, TOKEN), [500, 1000, 2000, 4000, 8000, 8000, 8000, 8000]);
  assert.deepEqual(await tried(relay.url, 'wrong'), [500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
});
