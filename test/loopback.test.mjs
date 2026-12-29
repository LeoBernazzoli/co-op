// The link between a hook or a command and its checkout's daemon: it goes through no proxy, and its silence ends the daemon.
import assert from 'node:assert/strict';
import { cpSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { request } from '../packages/daemon/src/client.ts';
import { COOP, developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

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

test('requests to the own daemon never go to a proxy; the relay link does from the next session on, and the password in its address is written nowhere', async () => {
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
    const address = `http://maya:pr0xy-pass@127.0.0.1:${port}`;
    // Its daemon runs, without a proxy, when the session that has one starts.
    await developer('alice', world.clones.alice, { url: 'wss://relay.example.invalid' }, TOKEN).hook('SessionStart');
    const alice = developer('alice', world.clones.alice, { url: 'wss://relay.example.invalid' }, TOKEN, {
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: address, http_proxy: address, HTTPS_PROXY: address, https_proxy: address, NO_PROXY: 'localhost', no_proxy: 'localhost',
    });
    await alice.hook('SessionStart');
    const status = await alice.coop('status');
    assert.equal(status.code, 0, status.stderr);
    await waitFor(() => seen.some((request) => request.url.startsWith('relay.example.invalid')), { what: 'the relay link to ask the proxy' });
    assert.deepEqual(seen.filter((request) => request.secret || !request.url.startsWith('relay.example.invalid')), []);
    const state = join(alice.clone, '.git', 'coop');
    const written = readdirSync(state, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
    assert.ok(written.some((text) => /^\S+ daemon .* up on port/m.test(text)), 'the log is among them');
    assert.doesNotMatch([status.stdout, status.stderr, ...written].join('\n'), /pr0xy-pass/);
    await alice.stop();
  });
});

test('a request carries large and non-ASCII bodies both ways, and fails on another status, a cut or endless answer, or silence', async () => {
  const server = createServer(async (req, res) => {
    if (req.url === '/silent') return;
    if (req.url === '/drip') {
      const drip = setInterval(() => res.write(' '), 50);
      return void res.on('close', () => clearInterval(drip));
    }
    if (req.url === '/flood') {
      const more = () => { while (!res.destroyed && res.write(Buffer.alloc(1024 * 1024, ' '))); };
      res.on('drain', more);
      return more();
    }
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
    await assert.rejects(ask('/drip', undefined, 200), /timed out/);
    await assert.rejects(ask('/flood', undefined, 20_000), /too long/);
  });
});

/** A copy of the built plugin whose idle limit is `ticks` seconds instead of minutes, and a daemon of it in `name`'s checkout. */
async function hurried(name, ticks) {
  const dist = join(world.dir, `dist-${name}`);
  cpSync(dirname(COOP), dist, { recursive: true });
  const script = join(dist, 'coop.mjs');
  const text = readFileSync(script, 'utf8');
  const [found, ...more] = text.match(/\+\+idleMinutes > IDLE_EXIT_MS \/ 6e4\) shutdown\(\);\s*\}, 6e4\)/g) ?? [];
  assert.ok(found && !more.length, 'the idle limit is where this test changes it');
  writeFileSync(script, text.replace(found, `++idleMinutes > ${ticks}) shutdown(); }, 1e3)`));
  const clone = world.clones[name];
  const env = { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: name };
  await run(process.execPath, [script, 'hook', 'SessionStart'], { cwd: clone, env, input: JSON.stringify({ session_id: name, cwd: clone, hook_event_name: 'SessionStart' }) });
  const state = JSON.parse(readFileSync(join(clone, '.git', 'coop', 'daemon.json'), 'utf8'));
  return { state, coop: (...args) => run(process.execPath, [script, ...args], { cwd: clone, env }), answers: () => request(state, 'GET', '/ping', undefined, 1_000).then(() => true, () => false) };
}

test('an open live view does not keep the daemon of a checkout where nobody works', async () => {
  const bob = await hurried('bob', 4);
  const url = new URL((await bob.coop('view', '--no-open')).stdout.trim());
  const poll = () => fetch(new URL('/view/state', url), { headers: { 'x-coop-secret': url.hash.slice(1) } }).then((res) => res.ok, () => false);
  assert.ok(await poll());
  // The daemon's own secret is work: with it the daemon outlives its limit.
  for (let i = 0; i < 7; i++) {
    await sleep(1_000);
    assert.ok(await bob.answers());
  }
  await waitFor(async () => !(await poll()), { timeoutMs: 15_000, what: 'the daemon to end under a page that polls' });
});

// SIGSTOP stands for the sleep of the computer: the clock goes on, the timers do not run.
test('a daemon that slept longer than the idle limit is still there when the computer wakes', { skip: process.platform === 'win32' }, async () => {
  const carol = await hurried('carol', 3);
  assert.ok(await carol.answers());
  process.kill(carol.state.pid, 'SIGSTOP');
  await sleep(6_000);
  process.kill(carol.state.pid, 'SIGCONT');
  await sleep(500);
  // One that ended never answers again; a slow machine may need more than one try.
  await waitFor(() => carol.answers(), { what: 'the daemon to answer after the sleep' });
});

test("after a crash, hooks and commands talk to the checkout's own daemon only, and it gets one again", async () => {
  const alice = developer('alice', world.clones.alice, relay, TOKEN);
  const at = join(alice.clone, '.git', 'coop', 'daemon.json');
  const stateNow = () => JSON.parse(readFileSync(at, 'utf8'));
  await alice.hook('SessionStart');
  const { pid, port, secret, build } = stateNow();
  process.kill(pid, 'SIGKILL');
  // A lock this young would pass for a daemon that is starting.
  utimesSync(join(alice.clone, '.git', 'coop', 'daemon.lock'), new Date(0), new Date(0));
  const heard = [];
  const other = createServer(async (req, res) => {
    heard.push(JSON.stringify([req.url, req.headers, Buffer.concat(await req.toArray()).toString('utf8')]));
    if (req.url !== '/hook') return res.end(JSON.stringify(req.url === '/ping' ? { ok: true, build, settings: 'any', origin: 'start' } : 'any'));
    res.end(JSON.stringify({ output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } } }));
  });
  await waitFor(() => new Promise((resolve) => other.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true))), { what: 'the port to be free' });
  try {
    const { stdout } = await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/a.ts', toolInput: { old_string: 'a = 1', new_string: 'a = "my words"' } });
    assert.doesNotMatch(stdout, /allow/);
    assert.ok(heard.length > 0, 'it was asked');
    for (const one of heard) assert.ok(!one.includes(secret) && !one.includes('my words'), one);
    assert.notEqual(stateNow().pid, pid);
    assert.equal((await alice.coop('status')).code, 0);
  } finally {
    other.closeAllConnections();
    await new Promise((resolve) => other.close(resolve));
  }
});

test('a request for a path that is no address is refused, and the daemon goes on', async () => {
  const alice = developer('alice', world.clones.alice, relay, TOKEN);
  await alice.hook('SessionStart');
  const state = JSON.parse(readFileSync(join(alice.clone, '.git', 'coop', 'daemon.json'), 'utf8'));
  assert.equal((await fetch(`http://127.0.0.1:${state.port}//`)).status, 400);
  await sleep(200);
  assert.ok((await request(state, 'GET', '/ping', undefined, 2_000)).ok);
});
