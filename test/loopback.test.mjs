// The link between a hook or a command and its checkout's daemon: it goes through no proxy.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { request } from '../packages/daemon/src/client.ts';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'loopback-token';

let world;
let relay;

before(async () => {
  world = await makeWorld({ 'src/a.ts': 'export const a = 1;\n' }, ['alice', 'bob', 'carol']);
  relay = await startRelay(world.dir, TOKEN);
});

after(async () => {
  for (const [name, clone] of Object.entries(world?.clones ?? {})) await developer(name, clone, relay, TOKEN).stop();
  await relay?.stop();
  world?.cleanup();
});

/** Listen on a free loopback port for the length of `use`. */
async function serving(server, use) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await use(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('requests to the own daemon never go to a proxy; the relay link still does', async () => {
  const seen = [];
  const proxy = createServer((req, res) => {
    seen.push({ url: req.url, secret: 'x-coop-secret' in req.headers });
    res.writeHead(502).end();
  });
  proxy.on('connect', (req, socket) => {
    seen.push({ url: req.url, secret: 'x-coop-secret' in req.headers });
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => socket.destroy());
  });
  await serving(proxy, async (port) => {
    const address = `http://127.0.0.1:${port}`;
    const alice = developer('alice', world.clones.alice, { url: 'wss://relay.example.invalid' }, TOKEN, {
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: address, http_proxy: address, HTTPS_PROXY: address, https_proxy: address, NO_PROXY: 'localhost', no_proxy: 'localhost',
    });
    await alice.hook('SessionStart');
    const status = await alice.coop('status');
    assert.equal(status.code, 0, status.stderr);
    await waitFor(() => seen.some((request) => request.url.startsWith('relay.example.invalid')), { what: 'the relay link to ask the proxy' });
    assert.deepEqual(seen.filter((request) => request.secret || !request.url.startsWith('relay.example.invalid')), []);
    await alice.stop();
  });
});

test('a request carries large and non-ASCII bodies both ways, and fails on another status, a cut answer or silence', async () => {
  const server = createServer(async (req, res) => {
    if (req.url === '/silent') return;
    if (req.url === '/cut') return void res.writeHead(200, { 'content-length': 100 }).write('{"a":', () => res.destroy());
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await sleep(50); // an answer that is not immediate
    res.writeHead(req.url === '/refused' ? 403 : 200).end(JSON.stringify({ secret: req.headers['x-coop-secret'], host: req.headers.host, got: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null }));
  });
  await serving(server, async (port) => {
    const ask = (path, body, timeoutMs = 5_000) => request({ port, secret: 'key' }, body === undefined ? 'GET' : 'POST', path, body, timeoutMs);
    const body = { text: 'perché 世界 \r\n\r\n'.repeat(100_000) };
    assert.deepEqual(await ask('/', body), { secret: 'key', host: `127.0.0.1:${port}`, got: body });
    assert.deepEqual((await ask('/')).got, null);
    await assert.rejects(ask('/refused'), /403/);
    await assert.rejects(ask('/cut'));
    await assert.rejects(ask('/silent', undefined, 200), /timed out/);
  });
});
