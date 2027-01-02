// The relay knows each person (#139): accesses made and taken back by commands, and what one can and cannot do with one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { WebSocket as WebSocketClient } from 'ws';
import { roomFor } from '../packages/daemon/src/git.ts';
import { openDatabase, People, secretHash } from '../packages/server/src/access.ts';
import { startServer } from '../packages/server/src/server.ts';
import { SERVER, developer, endProcess, git, makeWorld, removeTree, run, startRelay, waitFor } from './helpers.mjs';

const ADDRESS = 'wss://relay.example.com:7667';
const SHOP = 'github.com/acme/shop';
const DOCS = 'github.com/acme/docs';
const env = { COOP_TOKEN: '', COOP_DB: '', COOP_ADDRESS: '' };
/** What the relay puts in front of each line of its log. */
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /;

function folder(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-access-'));
  // In one step, relays first: Windows does not remove a database that is open.
  const running = [];
  t.after(async () => {
    for (const started of running) await started.stop();
    removeTree(dir);
  });
  const db = join(dir, 'relay.db');
  const command = (...args) => run(process.execPath, [SERVER, ...args, '--db', db], { env });
  /** Invites and returns the whole line. */
  const invite = async (name, ...repos) => {
    const made = await command('invite', name, ...repos.flatMap((repo) => ['--repo', repo]), '--address', ADDRESS);
    assert.equal(made.code, 0, made.stderr);
    return made.stdout.trim();
  };
  const relay = async (token = '') => {
    const started = await startRelay(dir, token);
    running.push(started);
    return started;
  };
  return { dir, db, command, invite, relay, running };
}

let ids = 0;
/** A 1.x client: a hello with a token, a room and a name, and nothing newer. */
async function join1x(t, relay, { token, user = 'someone', repo = SHOP, v = 1, clientId = `client-${String(++ids).padStart(6, '0')}` }) {
  const socket = new WebSocket(relay.url);
  t.after(() => socket.close());
  const got = [];
  const client = { clientId, got, closed: false, send: (message) => socket.send(JSON.stringify(message)) };
  client.next = (type, test = () => true) => waitFor(() => got.find((m) => m.t === type && test(m)), { what: `${type} for ${user}; got ${JSON.stringify(got)}` });
  /** Everything sent before this was dealt with. */
  client.settled = async () => {
    const before = got.filter((m) => m.t === 'pong').length;
    client.send({ t: 'ping' });
    await waitFor(() => got.filter((m) => m.t === 'pong').length > before, { what: 'pong' });
  };
  socket.addEventListener('message', (event) => got.push(JSON.parse(String(event.data))));
  socket.addEventListener('close', () => (client.closed = true));
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  client.send({ t: 'hello', v, room: roomFor(repo), token, clientId, user });
  client.first = await waitFor(() => got.find((m) => m.t === 'welcome' || m.t === 'error'), { what: 'an answer to hello' });
  return client;
}
const presence = (more = {}) => ({ t: 'presence', branch: 'b', what: '', lights: [], version: 1, ...more });

test('invite prints one line, people shows no secret, and the database keeps only a hash, for its owner alone', async (t) => {
  const { dir, command, invite } = folder(t);
  const line = await invite('Maya', 'git@github.com:Acme/Shop.git', 'https://maya:hunter2@github.com/acme/docs');
  assert.match(line, /^wss:\/\/relay\.example\.com:7667#[A-Za-z0-9_-]{43}$/);
  const secret = line.split('#')[1];
  const people = await command('people');
  assert.match(people.stdout, /^Maya\n +opens +github\.com\/acme\/shop\n +github\.com\/acme\/docs\n +created +20.* UTC\n +last seen +never\n$/);
  for (const file of readdirSync(dir)) {
    const content = readFileSync(join(dir, file), 'latin1');
    assert.ok(!content.includes(secret) && !content.includes('hunter2'), file);
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, file)).mode & 0o077, 0, file);
  }
  assert.ok(!(people.stdout + people.stderr).includes(secret));

  // The same person in another spelling, and names nobody could type or tell apart.
  for (const name of ['maya', 'MAYA ', 'Ｍaya']) assert.match((await command('invite', name, '--repo', SHOP, '--address', ADDRESS)).stderr, /already has an access/, name);
  for (const name of ['', '@all', 'ma\u200bya', 'ma\u202eya', 'a\u0007b', 'a\u00a0b', 'x'.repeat(61)]) {
    const refused = await command('invite', name, '--repo', SHOP, '--address', ADDRESS);
    assert.equal(refused.code, 1, JSON.stringify(name));
    assert.match(refused.stderr, /name/);
  }
  for (const repo of ['shop', './shop', 'acme/shop', 'https://github.com']) assert.match((await command('invite', 'bob', '--repo', repo, '--address', ADDRESS)).stderr, /not the address of a repository/, repo);
  assert.match((await command('invite', 'bob', '--repo', 'root:f2d3bdcf62cc', '--address', ADDRESS)).stderr, /the whole hash of the first commit/);
  assert.match((await command('invite', 'bob', '--address', ADDRESS)).stderr, /--repo/);
  assert.match((await command('invite', 'bob', '--repo', SHOP)).stderr, /--address/);
  assert.match((await command('remove', 'bob')).stderr, /nobody called bob/);
  // An address that is another machine for everyone who gets the line.
  const only = /This invite works on this machine only/;
  assert.match((await command('invite', 'bob', '--repo', SHOP, '--address', 'ws://localhost:7667')).stderr, only);
  assert.equal((await command('remove', 'bob')).code, 0);
  assert.doesNotMatch((await command('invite', 'bob', '--repo', SHOP, '--address', 'ws://192.168.1.20:7667')).stderr, only);
  assert.equal((await command('remove', 'bob')).code, 0);
  assert.equal((await command('remove', 'mAYA')).code, 0);
  assert.equal((await command('people')).stdout, '');
  assert.match((await command('invte', 'bob')).stderr, /unknown command/);
});

test('#812: invite warns on unspecified/IPv6 loopback hosts and ws:// without a port, while relays still refuse unspecified hosts', async (t) => {
  const { dir, command } = folder(t);
  const only = /This invite works on this machine only/;
  const noPort = /port 80[\s\S]*7667/;
  const inviteWith = async (addr) => {
    const made = await command('invite', 'bob', '--repo', SHOP, '--address', addr);
    assert.equal(made.code, 0, `${addr}: ${made.stderr}`);
    const lastLine = made.stdout.trimEnd().split('\n').at(-1);
    assert.ok(lastLine.startsWith(`${addr}#`) && /^[A-Za-z0-9_-]{43}$/.test(lastLine.slice(addr.length + 1)), `${addr}: ${made.stdout}`);
    assert.equal((await command('remove', 'bob')).code, 0);
    return made.stderr;
  };

  for (const addr of ['ws://0.0.0.0:7667', 'ws://[::]:7667', 'ws://[::1]:7667']) {
    const stderr = await inviteWith(addr);
    assert.match(stderr, only, addr);
    assert.doesNotMatch(stderr, noPort, addr);
  }
  for (const addr of ['ws://10.0.0.5', 'ws://[2001:db8::1]', 'ws://10.0.0.5/ws', 'ws://10.0.0.5?x=1', 'ws://10.0.0.5:', 'ws://[2001:db8::1]:']) {
    const stderr = await inviteWith(addr);
    assert.match(stderr, noPort, addr);
    assert.doesNotMatch(stderr, only, addr);
  }
  for (const addr of ['ws://10.0.0.5:80', 'ws://[2001:db8::1]:80', 'wss://relay.example.com', 'ws://10.0.0.5:7667', 'ws://10.0.0.5:80/ws', 'ws://10.0.0.5:80?x=1']) {
    const stderr = await inviteWith(addr);
    assert.doesNotMatch(stderr, noPort, addr);
    assert.doesNotMatch(stderr, only, addr);
  }
  for (const addr of ['ws://0.0.0.0', 'ws://[::]', 'ws://[::1]']) {
    const stderr = await inviteWith(addr);
    assert.match(stderr, only, addr);
    assert.match(stderr, noPort, addr);
  }

  // Unspecified hosts must stay non-loopback for server startup.
  for (const host of ['0.0.0.0', '::']) {
    const refused = await run(process.execPath, [SERVER, '--host', host, '--port', '0', '--db', join(dir, 'empty.db')], { env });
    assert.equal(refused.code, 1, host);
    assert.ok(refused.stderr.includes(`refusing to listen on ${host} without a team token or anyone invited`), `${host}: ${refused.stderr}`);
  }
});

test('#732: --repo takes one repository, and on github.com an owner and a name', async (t) => {
  const { command } = folder(t);
  // Two addresses in one, with a comma, a space or both between them.
  for (const repo of ['github.com/acme/shop,github.com/acme/web', 'github.com/acme/shop github.com/acme/web', 'github.com/acme/shop, github.com/acme/web']) {
    const refused = await command('invite', 'maya', '--repo', repo, '--address', ADDRESS);
    assert.equal(refused.code, 1, repo);
    assert.match(refused.stderr, /write --repo again for each/, repo);
  }
  // A page of a repository: the message gives the address to use. An owner alone is refused too.
  const page = await command('invite', 'maya', '--repo', 'https://github.com/acme/shop/tree/main', '--address', ADDRESS);
  assert.equal(page.code, 1);
  assert.match(page.stderr, /github\.com\/acme\/shop\b/);
  assert.equal((await command('invite', 'maya', '--repo', 'github.com/acme', '--address', ADDRESS)).code, 1);
  assert.equal((await command('people')).stdout, '', 'nobody was added');
  assert.equal((await command('allow', 'maya', '--repo', 'github.com/acme/shop,github.com/acme/web')).code, 1);

  // These are addresses of repositories, and still work.
  for (const [name, repo, board] of [
    ['ana', 'gitlab.com/acme/web/apps/shop', 'gitlab.com/acme/web/apps/shop'],
    ['ben', 'https://dev.azure.com/acme/My Shop/_git/web', 'dev.azure.com/acme/my shop/web'],
    ['cy', '/srv/git/my shop, old.git', '/srv/git/my shop, old'],
    ['di', 'https://github.com/acme/shop.git', 'github.com/acme/shop'],
    ['ed', 'git@github.com:acme/shop.git', 'github.com/acme/shop'],
  ]) {
    const ok = await command('invite', name, '--repo', repo, '--address', ADDRESS);
    assert.equal(ok.code, 0, `${repo}: ${ok.stderr}`);
    assert.ok(ok.stderr.includes(`  ${board}\n`), `${repo}: ${ok.stderr}`);
  }
  assert.equal((await command('invite', 'fay', '--repo', 'gitlab.com/acme/web', '--address', ADDRESS)).code, 0);
});

test('#917: a page of GitLab, Bitbucket or Codeberg is refused with the address to write, and so is an owner alone', async (t) => {
  const { command } = folder(t);
  const invited = await command('invite', 'maya', '--repo', 'github.com/acme/shop', '--address', ADDRESS);
  assert.equal(invited.code, 0, invited.stderr);
  const before = (await command('people')).stdout;
  // A page: the message gives the repository to write, on a GitLab of a company's own too.
  for (const [repo, write] of [
    ['https://gitlab.com/acme/shop/-/merge_requests/3', 'gitlab.com/acme/shop'],
    ['https://gitlab.com/acme/shop/-/tree/main', 'gitlab.com/acme/shop'],
    ['https://gitlab.example.com/acme/shop/-/issues', 'gitlab.example.com/acme/shop'],
    ['https://gitlab.com/acme/web/apps/shop/-/merge_requests/3', 'gitlab.com/acme/web/apps/shop'],
    ['https://bitbucket.org/acme/shop/src/main/', 'bitbucket.org/acme/shop'],
    ['https://codeberg.org/acme/shop/issues', 'codeberg.org/acme/shop'],
  ]) {
    for (const cmd of [['invite', 'bob', '--repo', repo, '--address', ADDRESS], ['allow', 'maya', '--repo', repo]]) {
      const refused = await command(...cmd);
      assert.equal(refused.code, 1, `${cmd[0]}: ${repo}`);
      assert.ok(refused.stderr.includes(`write ${write}`), `${cmd[0]}: ${repo}: ${refused.stderr}`);
    }
  }
  // An owner without a repository.
  for (const repo of ['gitlab.com/acme', 'bitbucket.org/acme', 'codeberg.org/acme']) {
    for (const cmd of [['invite', 'bob', '--repo', repo, '--address', ADDRESS], ['allow', 'maya', '--repo', repo]]) {
      const refused = await command(...cmd);
      assert.equal(refused.code, 1, repo);
      assert.match(refused.stderr, /not the address of a repository/);
    }
  }
  assert.equal((await command('people')).stdout, before, 'nobody was added, and maya has no more repositories');
  // These are addresses of repositories, and still work.
  for (const [name, repo, board] of [
    ['gl-group', 'gitlab.com/acme/web/apps/shop', 'gitlab.com/acme/web/apps/shop'],
    ['gl-dotgit', 'https://gitlab.com/acme/shop.git', 'gitlab.com/acme/shop'],
    ['bb-ssh', 'git@bitbucket.org:acme/shop.git', 'bitbucket.org/acme/shop'],
    ['bb-server', 'https://bitbucket.example.com/scm/acme/shop.git', 'bitbucket.example.com/acme/shop'],
    ['local', '/srv/-/shop.git', '/srv/-/shop'],
  ]) {
    const ok = await command('invite', name, '--repo', repo, '--address', ADDRESS);
    assert.equal(ok.code, 0, `${repo}: ${ok.stderr}`);
    assert.ok(ok.stderr.includes(`  ${board}\n`), `${repo}: ${ok.stderr}`);
  }
});

test('a group named scm on a host that is no Bitbucket Server is part of the path, so two repositories keep two boards', async (t) => {
  const { command, invite, relay: start } = folder(t);
  const nested = 'gitlab.com/scm/team/repo';
  const flat = 'gitlab.com/team/repo';
  // `repo` in the subgroup `team` of the group `scm` is not `repo` in the group `team`.
  for (const [name, repo, board] of [
    ['ana', 'https://gitlab.com/scm/team/repo.git', nested],
    ['ben', 'git@gitlab.com:scm/team/repo.git', nested],
    ['cy', 'https://gitlab.com/team/repo.git', flat],
  ]) {
    const ok = await command('invite', name, '--repo', repo, '--address', ADDRESS);
    assert.equal(ok.code, 0, `${repo}: ${ok.stderr}`);
    assert.ok(ok.stderr.includes(`  ${board}\n`), `${repo}: ${ok.stderr}`);
  }
  // An invite for one of the two does not open the other.
  const dee = await invite('dee', 'https://gitlab.com/scm/team/repo.git');
  const relay = await start();
  assert.equal((await join1x(t, relay, { token: dee, repo: nested })).first.t, 'welcome');
  assert.equal((await join1x(t, relay, { token: dee, repo: flat })).first.code, 'repository');

  // On github.com, bitbucket.org and codeberg.org a leading `scm/` is part of the path too: no owner, a name and another.
  const before = (await command('people')).stdout;
  for (const host of ['github.com', 'bitbucket.org', 'codeberg.org']) {
    const repo = `${host}/scm/team/repo`;
    for (const cmd of [['invite', 'bob', '--repo', repo, '--address', ADDRESS], ['allow', 'ana', '--repo', repo]]) {
      const refused = await command(...cmd);
      assert.equal(refused.code, 1, `${cmd[0]}: ${repo}`);
      assert.match(refused.stderr, /not the address of a repository/, repo);
    }
  }
  assert.equal((await command('people')).stdout, before, 'nobody was added, and nobody has more repositories');

  // A Bitbucket Server writes `scm/project/repo` over https and `project/repo` over ssh: one board for both.
  const made = await command('invite', 'eve', '--repo', 'https://bitbucket.example.com/scm/shop/cart.git', '--address', ADDRESS);
  assert.equal(made.code, 0, made.stderr);
  assert.ok(made.stderr.includes('  bitbucket.example.com/shop/cart\n'), made.stderr);
  const one = await command('allow', 'eve', '--repo', 'ssh://git@bitbucket.example.com:7999/shop/cart.git');
  assert.equal(one.stdout, 'eve can now use the relay, with the same secret, on:\n  bitbucket.example.com/shop/cart\n');
});

test('a port in use, an old Node.js and the warning about SQLite do not get in the way of who sets up a relay', async (t) => {
  const { dir, db, command, relay } = folder(t);
  const running = await relay();
  const { port } = running;
  const preloaded = (name, code, ...args) => {
    writeFileSync(join(dir, name), code);
    return run(process.execPath, ['--require', join(dir, name), SERVER, ...args], { env: { ...env, NODE_NO_WARNINGS: '', NODE_OPTIONS: '' } });
  };

  const alice = await join1x(t, running, { token: '', user: 'alice' });
  const refused = `coop-server: port ${port} is in use, perhaps by a relay that already runs: stop it, or choose another --port\n`;
  // The other address too: macOS lets both listen, and the board would be split. The last one starts at the same
  // moment as the first: nothing answers it yet when it looks.
  const race = (file) => preloaded('race.cjs', "const net = require('node:net'); const { connect } = net; net.connect = (to, ...rest) => connect({ ...to, port: 1 }, ...rest);", '--port', port, '--db', file);
  for (const [second, said] of [
    [() => run(process.execPath, [SERVER, '--port', port, '--db', db], { env }), refused],
    [() => run(process.execPath, [SERVER, '--port', port, '--db', db, '--host', '0.0.0.0'], { env }), refused],
    [() => race(join(dir, 'other.db')), refused],
    [() => race(db), `coop-server: another relay already runs on ${db}: stop that one, or give this one a database of its own with --db\n`],
  ]) {
    const busy = await second();
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, TIME);
    assert.equal(busy.stdout + busy.stderr.replace(TIME, ''), said);
    const { peers } = (await join1x(t, running, { token: '', user: 'carol' })).first;
    assert.equal(peers.find((peer) => peer.clientId === alice.clientId).online, true, 'who is connected to the first relay stays online');
  }

  // Stands in for an older Node.js, which has no node:sqlite.
  const old = await preloaded('old.cjs', `
    Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.12.0' } });
    const Module = require('node:module');
    const load = Module._load;
    Module._load = (id, ...rest) => { if (id === 'node:sqlite') throw new Error('No such built-in module'); return load(id, ...rest); };
  `, '--help');
  assert.equal(old.code, 1);
  assert.equal(old.stdout + old.stderr, `coop-server: Node.js 22.13 or newer is needed, and this is 22.12.0 (${process.execPath})\n`);

  const warned = await preloaded('warn.cjs', "setImmediate(() => process.emitWarning('something else', 'ExperimentalWarning'));", 'invite', 'maya', '--repo', SHOP, '--address', ADDRESS, '--db', db);
  assert.equal(warned.code, 0, warned.stderr);
  assert.doesNotMatch(warned.stderr, /SQLite/);
  assert.match(warned.stderr, /ExperimentalWarning: something else/);
  assert.match(warned.stderr, /In any other agent: the whole line as team_token in ~\/\.coop\/config\.json\./);
  assert.equal((await command('people')).stderr, '');
});

test('an access opens its repositories only, under its own name, with the secret or the whole line', async (t) => {
  const { command, invite, relay: start } = folder(t);
  const maya = await invite('Maya', SHOP);
  const relay = await start();
  const zoe = await invite('zoe', SHOP, DOCS); // while it runs
  const a = await join1x(t, relay, { token: maya, user: 'zoe' });
  assert.equal(a.first.t, 'welcome');
  const b = await join1x(t, relay, { token: zoe.split('#')[1], user: 'Maya' });
  assert.deepEqual(b.first.peers.map((p) => p.user), ['Maya']);
  assert.equal((await a.next('presence')).peer.user, 'zoe');

  const elsewhere = await join1x(t, relay, { token: maya, repo: DOCS });
  assert.equal(elsewhere.first.code, 'repository');
  for (const token of ['', 'guess', `${maya}x`, ADDRESS]) assert.equal((await join1x(t, relay, { token })).first.code, 'auth', token);
  assert.match((await command('people')).stdout, /Maya[^]*last seen +20/);
  assert.ok(!relay.output().includes(maya.split('#')[1]));

  // A refused connection is not listened to any more, also while it closes.
  const socket = new WebSocket(relay.url);
  const got = [];
  socket.addEventListener('message', (event) => got.push(JSON.parse(String(event.data)).t));
  socket.addEventListener('open', () => {
    for (const token of ['guess', maya]) socket.send(JSON.stringify({ t: 'hello', v: 1, room: roomFor(SHOP), token, clientId: 'client-retry', user: 'x' }));
  });
  await new Promise((resolve) => socket.addEventListener('close', resolve));
  assert.deepEqual(got, ['error']);
});

test('allow opens one more repository to the same secret, while the relay runs, and only that one', async (t) => {
  const { command, invite, relay: start } = folder(t);
  const maya = await invite('Maya', SHOP);
  const relay = await start();
  const working = await join1x(t, relay, { token: maya });
  assert.equal((await join1x(t, relay, { token: maya, repo: DOCS })).first.code, 'repository');
  const allowed = await command('allow', 'mAYA', '--repo', 'git@github.com:Acme/Docs.git');
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.match(allowed.stdout, /^Maya can now .*\n +github\.com\/acme\/shop\n +github\.com\/acme\/docs\n$/);
  assert.equal((await join1x(t, relay, { token: maya, repo: DOCS })).first.t, 'welcome');
  assert.equal((await join1x(t, relay, { token: maya, repo: 'github.com/acme/api' })).first.code, 'repository');
  await working.settled();
  assert.equal(working.closed, false, 'who is connected stays so');

  // Several at the same time: each one counts.
  const more = Array.from({ length: 8 }, (_, i) => `github.com/acme/more${i}`);
  await Promise.all(more.map((repo) => command('allow', 'maya', '--repo', repo)));
  const { stdout } = await command('allow', 'maya', '--repo', DOCS);
  assert.deepEqual(more.filter((repo) => !stdout.includes(repo)), []);
  assert.equal(stdout.match(/acme\/docs/g).length, 1, 'one that was open already is not listed twice');

  assert.match((await command('allow', 'maya')).stderr, /--repo/);
  assert.match((await command('allow', 'maya', '--repo', 'shop')).stderr, /not the address of a repository/);
  await command('remove', 'maya');
  assert.match((await command('allow', 'maya', '--repo', DOCS)).stderr, /nobody called maya/);
  assert.equal((await join1x(t, relay, { token: maya })).first.code, 'auth');
});

test('noting who is connected is one write to the disk, however many they are', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-access-'));
  const db = openDatabase(join(dir, 'relay.db'));
  t.after(() => {
    db.close();
    removeTree(dir);
  });
  const people = new People(db);
  const hashes = Array.from({ length: 50 }, (_, i) => secretHash(people.invite(`p${i}`, [SHOP]).secret));
  // The log grows by at least one page of 4 KB at each commit.
  const log = () => statSync(join(dir, 'relay.db-wal')).size;
  const before = log();
  people.seen(hashes.slice(1));
  assert.ok(log() - before < 25 * 4096, `${log() - before} bytes`);
  assert.deepEqual(people.list().filter((one) => !one.lastSeen).map((one) => one.name), ['p0']);
});

test('who has access to one repository reads and withdraws nothing of another', async (t) => {
  const { invite, relay: start } = folder(t);
  const [maya, zoe] = [await invite('maya', SHOP), await invite('zoe', DOCS)];
  const relay = await start();
  const a = await join1x(t, relay, { token: maya });
  a.send(presence({ what: 'secret work' }));
  a.send({ t: 'plan', title: 'secret plan', text: 'x', tasks: [], nodes: [], version: 1 });
  a.send({ t: 'note', id: 'note-secret-1', to: '@all', about: '', text: 'secret note' });
  a.send({ t: 'decide', id: 'decision-secret', node: 'a.ts', text: 'secret decision', commit: '' });
  await a.settled();
  const z = await join1x(t, relay, { token: zoe, repo: DOCS });
  const { peers, plans, notes, decisions } = z.first;
  assert.deepEqual({ peers, plans, notes, decisions }, { peers: [], plans: [], notes: [], decisions: [] });
  z.send({ t: 'undecide', id: 'decision-secret' });
  assert.equal((await z.next('decided')).error, 'no such decision');
  // They are there, for the repository they belong to.
  const { first } = await join1x(t, relay, { token: maya });
  assert.deepEqual([first.peers.length, first.plans.length, first.notes.length, first.decisions.length], [1, 1, 1, 1]);
});

test('nobody takes over a checkout, reads its notes, or puts a name on work that is not theirs', async (t) => {
  const { invite, relay: start } = folder(t);
  const [maya, mallory, zoe] = [await invite('Élodie', SHOP), await invite('mallory', SHOP), await invite('zoe', SHOP)];
  const relay = await start();
  const a = await join1x(t, relay, { token: maya });
  a.send(presence({ what: 'mine' }));
  await a.settled();
  const thief = await join1x(t, relay, { token: mallory, user: 'Élodie', clientId: a.clientId });
  assert.equal(thief.first.code, 'client');
  await a.settled(); // still connected

  const m = await join1x(t, relay, { token: mallory, user: 'Élodie' });
  assert.ok(!m.got.some((x) => x.t === 'error'));
  const z = await join1x(t, relay, { token: zoe });
  z.send({ t: 'note', id: 'note-000001', to: 'élodie', about: '', text: 'for her only' });
  assert.equal((await z.next('sent')).online, 1);
  await a.next('note');
  // One that waits for a checkout of hers that is not connected yet, by the same rule for names.
  const second = await join1x(t, relay, { token: maya });
  assert.deepEqual(second.first.notes.map((n) => n.text), ['for her only']);
  await m.settled();
  assert.ok(!m.got.some((x) => x.t === 'note'));
  assert.deepEqual((await join1x(t, relay, { token: mallory, user: 'Élodie' })).first.notes, []);

  const files = [{ path: 'a.ts', hash: 'a'.repeat(16) }];
  m.send(presence({ user: 'zoe', clientId: z.clientId, builtOn: { clientId: a.clientId, user: 'zoe', files, also: [{ clientId: 'nobody-knows-1', user: 'zoe', files }] } }));
  const { peer } = await z.next('presence', (x) => x.peer.builtOn);
  assert.deepEqual([peer.user, peer.clientId, peer.builtOn.user, peer.builtOn.also[0].user], ['mallory', m.clientId, 'Élodie', 'someone']);
  m.send({ t: 'decide', id: 'decision-0001', node: 'a.ts', text: 'x', commit: '', author: 'zoe' });
  assert.equal((await z.next('decision')).decision.author, 'mallory');
  m.send({ t: 'code-request', to: a.clientId, id: 'request-0001', path: 'a.ts', symbol: '', want: 'text', from: z.clientId, user: 'zoe' });
  const asked = await a.next('code-request');
  assert.deepEqual([asked.from, asked.user], [m.clientId, 'mallory']);
});

test('the relay passes on one answer to each request for code, from the checkout that was asked', async (t) => {
  const { relay: start } = folder(t);
  const relay = await start('team');
  const [a, b, c] = [await join1x(t, relay, { token: 'team' }), await join1x(t, relay, { token: 'team' }), await join1x(t, relay, { token: 'team' })];
  const answer = (id, text) => ({ t: 'code-reply', to: a.clientId, id, ok: true, error: '', path: 'a.ts', symbol: '', status: 'modified', base: '', text, lines: null, truncated: false });
  a.send({ t: 'code-request', to: b.clientId, id: 'request-0001', path: 'a.ts', symbol: '', want: 'text' });
  await b.next('code-request');
  c.send(answer('request-0001', 'of one who was not asked'));
  await c.settled();
  for (const message of [answer('request-0002', 'to no request'), answer('request-0001', 'hers'), answer('request-0001', 'hers again')]) b.send(message);
  await b.settled();
  await a.settled();
  assert.deepEqual(a.got.filter((m) => m.t === 'code-reply').map((m) => [m.from, m.text]), [[b.clientId, 'hers']]);
});

test('a removed person is disconnected within seconds, and stays on the board as one who left', async (t) => {
  const { dir, db, command, invite, relay: start } = folder(t);
  const maya = await invite('maya', SHOP);
  const zoe = await invite('zoe', SHOP);
  const relay = await start();
  const a = await join1x(t, relay, { token: maya });
  const z = await join1x(t, relay, { token: zoe });
  a.send(presence({ what: 'half done' }));
  await z.next('presence', (x) => x.peer.what === 'half done');
  assert.equal((await command('remove', 'Maya')).code, 0);
  assert.match((await a.next('error')).message, /removed/);
  await waitFor(() => a.closed, { what: 'the connection to close', timeoutMs: 4000 });
  const left = await z.next('presence', (x) => x.peer.clientId === a.clientId && !x.peer.online);
  assert.equal(left.peer.what, 'half done');
  await z.settled();
  const again = await join1x(t, relay, { token: maya });
  assert.match(again.first.message, /was removed/);
  assert.equal(again.first.code, 'auth');

  // Her checkout is nobody else's while it is on the board; invited again, she has it back and the old secret stays dead.
  assert.equal((await join1x(t, relay, { token: zoe, clientId: a.clientId })).first.code, 'client');
  for (const [i, to] of ['maya', '@all'].entries()) z.send({ t: 'note', id: `note-while-away-${i}`, to, about: '', text: `to ${to}` });
  await z.settled();
  const renewed = await invite('maya', SHOP);
  assert.equal((await join1x(t, relay, { token: maya, clientId: a.clientId })).first.code, 'auth');
  const back = await join1x(t, relay, { token: renewed, clientId: a.clientId });
  assert.deepEqual(back.first.notes.map((note) => note.text), ['to maya', 'to @all'], 'the notes that waited are still hers');

  // Removed for good and off the board: whoever works in that checkout now can have it.
  await command('remove', 'maya');
  await z.next('presence', () => relay.output().split('leave maya').length > 2);
  const direct = new DatabaseSync(db);
  direct.prepare('DELETE FROM presence WHERE client_id = ?').run(a.clientId);
  direct.close();
  assert.equal((await join1x(t, relay, { token: zoe, clientId: a.clientId })).first.t, 'welcome');

  // The last one removed does not open the relay, neither now nor after a restart.
  await command('remove', 'zoe');
  await waitFor(() => z.closed, { what: 'zoe to be disconnected', timeoutMs: 4000 });
  assert.equal((await join1x(t, relay, { token: '' })).first.code, 'auth');
  await relay.stop();
  const restarted = await start();
  assert.equal((await join1x(t, restarted, { token: '' })).first.code, 'auth');
});

test('#733: a note to a name never invited to this repository is refused and not stored, and one to who was invited waits', async (t) => {
  const { db, command, invite, relay: start } = folder(t);
  const ann = await invite('ann', SHOP);
  await invite('Bob', SHOP);
  await invite('dora', DOCS);
  await invite('zoe', SHOP);
  await command('remove', 'zoe');
  const relay = await start();
  const a = await join1x(t, relay, { token: ann });
  let sent = 0;
  const note = async (to) => {
    const id = `note-733-${++sent}`;
    a.send({ t: 'note', id, to, about: '', text: `to ${to}` });
    const { online, error } = await a.next('sent', (x) => x.id === id);
    return { online, error };
  };
  const refused = (name) => ({ online: 0, error: `nobody called "${name}" was invited to this repository` });
  assert.deepEqual(await note('bbo'), refused('bbo'));
  assert.deepEqual(await note('dora'), refused('dora'), 'the same answer as for a name nobody has');
  const kept = { online: 0, error: undefined };
  assert.deepEqual(await note('bOB'), kept, 'invited, never connected');
  assert.deepEqual(await note('ZOE'), kept, 'removed');
  assert.deepEqual(await note('@all'), kept);
  const direct = new DatabaseSync(db);
  const stored = direct.prepare('SELECT to_user FROM note ORDER BY id').all().map((row) => row.to_user);
  direct.close();
  assert.deepEqual(stored, ['bOB', 'ZOE', '@all']);

  const zoe = await join1x(t, relay, { token: await invite('zoe', SHOP) });
  assert.deepEqual(zoe.first.notes.map((n) => n.text), ['to ZOE', 'to @all'], 'invited again, she has what waited');
});

test('#733: a relay with a team token, or without invites, keeps a note to any name', async (t) => {
  const open = folder(t);
  const team = folder(t);
  // Invites are not used next to a team token, so they say nothing about who is there.
  await team.invite('maya', SHOP);
  for (const [relay, token] of [[await open.relay(), ''], [await team.relay('team-token'), 'team-token']]) {
    const a = await join1x(t, relay, { token, user: 'ann' });
    a.send({ t: 'note', id: 'note-733-any', to: 'bbo', about: '', text: 'for later' });
    assert.equal((await a.next('sent')).error, undefined);
    const b = await join1x(t, relay, { token, user: 'BBO' });
    assert.deepEqual(b.first.notes.map((n) => n.text), ['for later']);
  }
});

test('a relay with a team token works as before, says that names are not checked, and does not use accesses', async (t) => {
  const { invite, relay: start } = folder(t);
  const maya = await invite('maya', SHOP);
  const relay = await start('team-token');
  await waitFor(() => /names are not checked/.test(relay.output()), { what: 'the line in the log' });
  const a = await join1x(t, relay, { token: 'team-token', user: 'anyone', repo: DOCS });
  assert.equal(a.first.t, 'welcome');
  assert.equal((await join1x(t, relay, { token: 'team-token', user: 'other', repo: DOCS, clientId: a.clientId })).first.t, 'welcome');
  assert.equal((await join1x(t, relay, { token: maya })).first.code, 'auth');
});

test('open on loopback until someone is invited; on a network it does not start with neither', async (t) => {
  const { db, invite, relay: start, running } = folder(t);
  const relay = await start();
  assert.match(relay.output(), /listening on ws:\/\/127\.0\.0\.1:\d+ \(this machine only: for teammates on your network, start it with --host 0\.0\.0\.0\)\n/);
  const a = await join1x(t, relay, { token: '', user: 'dana' });
  assert.equal(a.first.t, 'welcome');
  const network = () => run(process.execPath, [SERVER, '--host', '0.0.0.0', '--port', '0', '--db', join(db, '..', 'other.db')], { env });
  const refused = await network();
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /refusing to listen on 0\.0\.0\.0 without a team token or anyone invited/);
  await invite('maya', SHOP);
  await waitFor(() => a.closed, { what: 'who was not invited to be disconnected', timeoutMs: 4000 });
  await relay.stop();

  const child = spawn(process.execPath, [SERVER, '--host', '0.0.0.0', '--port', '0', '--db', db], { env: { ...process.env, ...env } });
  running.push({ stop: () => endProcess(child) });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  await waitFor(() => /listening on ws:\/\/0\.0\.0\.0:\d+\n/.test(output), { what: 'a relay with someone invited to start on a network' });
});

test('#713: --version and -h answer without a database, and the line at the start has the time and the version', async (t) => {
  const { dir, relay: start } = folder(t);
  const missing = join(dir, 'never', 'made.db');
  const version = await run(process.execPath, [SERVER, '--version', '--db', missing], { env });
  assert.deepEqual({ code: version.code, stderr: version.stderr }, { code: 0, stderr: '' });
  assert.match(version.stdout, /^\d+\.\d+\.\d+\+[0-9a-f]{10}\n$/);
  const short = await run(process.execPath, [SERVER, '-h', '--db', missing], { env });
  assert.deepEqual(short, await run(process.execPath, [SERVER, '--help', '--db', missing], { env }));
  assert.equal(short.code, 0);
  assert.match(short.stdout, /^  --version /m);
  assert.throws(() => statSync(join(dir, 'never')));

  const relay = await start();
  const line = relay.output().split('\n').find((one) => one.includes('listening on'));
  assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z coop-server (\S+) listening on ws:\/\/127\.0\.0\.1:\d+ /);
  assert.equal(/coop-server (\S+) /.exec(line)[1], version.stdout.trim());
});

test('#731: people, allow and remove end with 1 where there is no database, and make none', async (t) => {
  const { dir } = folder(t);
  for (const args of [['people'], ['allow', 'Maya'], ['remove', 'Maya']]) {
    const missing = join(dir, `typo-${args[0]}`, 'relay.db');
    const answer = await run(process.execPath, [SERVER, ...args, '--db', missing], { env });
    assert.equal(answer.code, 1, args.join(' '));
    assert.equal(answer.stdout, '', args.join(' '));
    assert.ok(answer.stderr.includes(`no database at ${missing}`), answer.stderr);
    assert.match(answer.stderr, /--db/, args.join(' '));
    assert.throws(() => statSync(join(dir, `typo-${args[0]}`)), `${args.join(' ')} made a folder`);
  }

  // invite makes the database: on a new machine it can be the first command.
  const fresh = join(dir, 'typo-invite', 'relay.db');
  const made = await run(process.execPath, [SERVER, 'invite', 'Maya', '--repo', SHOP, '--address', ADDRESS, '--db', fresh], { env });
  assert.equal(made.code, 0, made.stderr);
  assert.match(made.stdout, /^wss:\/\/relay\.example\.com:7667#[A-Za-z0-9_-]{43}\n$/);

  // A database that is there and holds nobody answers as it did, with 0.
  const empty = join(dir, 'empty.db');
  openDatabase(empty).close();
  const people = await run(process.execPath, [SERVER, 'people', '--db', empty], { env });
  assert.deepEqual({ code: people.code, stdout: people.stdout }, { code: 0, stdout: '' });
  assert.match(people.stderr, /^nobody has an access in /);
});

test('#820: the relay and its commands name the file SQLite could not read', async (t) => {
  const { db, command } = folder(t);
  const original = Buffer.from('this is not a database\n');
  writeFileSync(db, original);
  for (const args of [
    ['invite', 'Maya', '--repo', SHOP, '--address', ADDRESS],
    ['allow', 'Maya', '--repo', SHOP],
    ['people'],
    ['remove', 'Maya'],
    ['--port', '0'],
  ]) {
    const answer = await command(...args);
    assert.equal(answer.code, 1, args.join(' '));
    assert.equal(answer.stdout, '', args.join(' '));
    assert.ok(answer.stderr.includes(db), answer.stderr);
    assert.match(answer.stderr, /file is not a database/, args.join(' '));
    assert.match(answer.stderr, /Restoring a copy/, args.join(' '));
    // A person reads what a command says at once: only the relay's own line goes to a log.
    assert.equal(TIME.test(answer.stderr), args[0] === '--port', answer.stderr);
    assert.deepEqual(readFileSync(db), original, args.join(' '));
  }
});

test('#863: a mistyped option has the time in front when it is the relay that does not start, and not after a command', async (t) => {
  const { command } = folder(t);
  for (const [args, timed] of [
    [['--prot', '7667'], true],
    [['--port', 'none'], true],
    [['invite', 'maya', '--repos', SHOP], false],
    [['install', '--port', 'none'], false],
    [['uninstall', 'maya'], false],
    [['invte', 'maya'], false],
  ]) {
    const answer = await command(...args);
    assert.equal(answer.code, 1, args.join(' '));
    assert.equal(TIME.test(answer.stderr), timed, answer.stderr);
    assert.match(answer.stderr.replace(TIME, ''), /^coop-server: /, args.join(' '));
  }
});

// Windows has no SIGTERM, and ends a process that is sent a SIGINT at once.
test('#863: a relay that is told to stop says so in its log, with the time', { skip: process.platform === 'win32' }, async (t) => {
  const { db, running } = folder(t);
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const child = spawn(process.execPath, [SERVER, '--port', '0', '--db', db], { env: { ...process.env, ...env } });
    running.push({ stop: () => endProcess(child) });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    const closed = new Promise((resolve) => child.on('close', resolve));
    await waitFor(() => /listening on /.test(output), { what: 'relay to start' });
    child.kill(signal);
    assert.equal(await closed, 0, signal);
    const last = output.trimEnd().split('\n').at(-1);
    assert.match(last, TIME);
    assert.equal(last.replace(TIME, ''), `coop-server was told to stop (${signal})`);
  }
});

test('#813: a path that starts with ~/ is in the home folder, as an option and as a variable', async (t) => {
  const { dir, running } = folder(t);
  const home = join(dir, 'home');
  const cwd = join(dir, 'elsewhere');
  mkdirSync(home);
  mkdirSync(cwd);
  const own = { ...env, COOP_TLS_CERT: '', COOP_TLS_KEY: '', COOP_PORT: '', COOP_HOST: '', HOME: home, USERPROFILE: home };
  const server = (args, more = {}) => run(process.execPath, [SERVER, ...args], { env: { ...own, ...more }, cwd });
  const inviting = (name) => ['invite', name, '--repo', SHOP, '--address', ADDRESS];
  const board = join(home, 'board.db');

  const made = await server([...inviting('maya'), '--db=~/board.db']);
  assert.equal(made.code, 0, made.stderr);
  assert.ok(made.stderr.includes(`on ${board}, on:`), made.stderr);
  assert.match((await server(['people'], { COOP_DB: '~/board.db' })).stdout, /^maya\n/);
  assert.equal((await server(['allow', 'maya', '--repo', DOCS, '--db', '~/board.db'])).code, 0);
  assert.match((await server(['people', '--db', board])).stdout, /acme\/docs/);
  assert.ok((await server(['people', '--db=~/none.db'])).stderr.includes(`no database at ${join(home, 'none.db')}`));
  if (process.platform === 'win32') assert.match((await server(['people', '--db=~\\board.db'])).stdout, /^maya\n/);

  // The relay itself knows who was invited.
  const child = spawn(process.execPath, [SERVER, '--port', '0', '--db=~/board.db'], { env: { ...process.env, ...own }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  running.push({ stop: () => endProcess(child) });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const port = await waitFor(() => /listening on ws:\/\/[^:]+:(\d+)/.exec(output)?.[1], { what: 'relay to start' });
  const maya = await join1x(t, { url: `ws://127.0.0.1:${port}` }, { token: made.stdout.trim().split('#')[1], user: 'maya' });
  assert.equal(maya.first.t, 'welcome', JSON.stringify(maya.first));
  assert.equal((await server(['remove', 'maya', '--db=~/board.db'])).code, 0);

  // The certificate is read first, so the key is asked for once there is one.
  writeFileSync(join(home, 'cert.pem'), '');
  const noCert = `cannot read the TLS certificate ${join(home, 'none.pem')}`;
  const noKey = `cannot read the TLS key ${join(home, 'key.pem')}`;
  for (const [args, more, said] of [
    [['--tls-cert=~/none.pem', '--tls-key=~/key.pem'], {}, noCert],
    [['--tls-cert=~/cert.pem', '--tls-key=~/key.pem'], {}, noKey],
    [[], { COOP_TLS_CERT: '~/none.pem', COOP_TLS_KEY: '~/key.pem' }, noCert],
    [[], { COOP_TLS_CERT: '~/cert.pem', COOP_TLS_KEY: '~/key.pem' }, noKey],
  ]) {
    const failed = await server([...args, '--db', board], more);
    assert.equal(failed.code, 1);
    assert.ok(failed.stderr.includes(said), failed.stderr);
  }
  assert.deepEqual(readdirSync(cwd), [], 'nothing was made where it was started');

  // Anything else is taken as it is.
  for (const path of ['./~/board.db', '~maya/board.db', 'board~.db', ':memory:']) {
    const kept = await server([...inviting('ann'), '--db', path]);
    assert.equal(kept.code, 0, kept.stderr);
    assert.ok(kept.stderr.includes(`on ${path}, on:`), kept.stderr);
    if (path !== ':memory:') assert.ok(statSync(join(cwd, path)).isFile(), path);
  }
});

test('#763: bad --port and COOP_PORT name their source and value, and --port wins over COOP_PORT', async (t) => {
  const { db, running } = folder(t);
  const k8s = 'tcp://10.96.12.7:7667';
  const startWith = (args, extraEnv = {}) => {
    const child = spawn(process.execPath, [SERVER, ...args, '--db', db], {
      env: { ...process.env, ...env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const done = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    const stop = () => (child.exitCode !== null ? done : (child.kill(), done));
    running.push({ stop });
    return { output: () => output, done, stop, exited: () => child.exitCode !== null };
  };

  for (const [args, extraEnv, expected] of [
    [[], { COOP_PORT: k8s }, `coop-server: bad COOP_PORT: ${k8s}\n`],
    [[], { COOP_PORT: '   ' }, 'coop-server: bad COOP_PORT:    \n'],
    [['--port', 'abc'], {}, 'coop-server: bad --port: abc\n'],
    [['--port', ''], {}, 'coop-server: bad --port: \n'],
    [['--port', '   '], {}, 'coop-server: bad --port:    \n'],
    [['--port', '1.5'], {}, 'coop-server: bad --port: 1.5\n'],
    [['--port=-1'], {}, 'coop-server: bad --port: -1\n'],
    [['--port', '65536'], {}, 'coop-server: bad --port: 65536\n'],
    [['--port', '1e3'], {}, 'coop-server: bad --port: 1e3\n'],
    [['--port', '0x10'], {}, 'coop-server: bad --port: 0x10\n'],
  ]) {
    const failed = await run(process.execPath, [SERVER, ...args, '--db', db], { env: { ...env, ...extraEnv } });
    assert.equal(failed.code, 1, JSON.stringify({ args, extraEnv }));
    assert.match(failed.stderr, TIME);
    assert.equal(failed.stdout + failed.stderr.replace(TIME, ''), expected);
  }
  const missing = await run(process.execPath, [SERVER, '--port'], { env });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /argument missing/);

  for (const extraEnv of [{}, { COOP_PORT: k8s }]) {
    const started = startWith(['--port', '0'], extraEnv);
    await waitFor(() => /listening on ws:\/\/127\.0\.0\.1:[1-9]\d*/.test(started.output()) || started.exited(), { what: 'relay to listen on a free port' });
    assert.match(started.output(), /listening on ws:\/\/127\.0\.0\.1:[1-9]\d*/);
    await started.stop();
  }

  const empty = startWith([], { COOP_PORT: '' });
  await waitFor(() => /listening on ws:\/\/127\.0\.0\.1:7667|port 7667 is in use/.test(empty.output()) || empty.exited(), { what: 'empty COOP_PORT to fall back to 7667' });
  assert.match(empty.output(), /listening on ws:\/\/127\.0\.0\.1:7667|port 7667 is in use/);
  await empty.stop();
});

test('the database of an older relay is upgraded with what it holds', async (t) => {
  const { db, command, invite, relay: start } = folder(t);
  const old = new DatabaseSync(db);
  old.exec(`CREATE TABLE presence (room TEXT NOT NULL, client_id TEXT NOT NULL, user TEXT NOT NULL, branch TEXT NOT NULL, what TEXT NOT NULL,
      lights TEXT NOT NULL, version INTEGER NOT NULL, online INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (room, client_id));
    CREATE TABLE decision (id TEXT PRIMARY KEY, room TEXT NOT NULL, node TEXT NOT NULL, text TEXT NOT NULL, author TEXT NOT NULL,
      author_client TEXT NOT NULL, commit_sha TEXT NOT NULL, at INTEGER NOT NULL);`);
  old.prepare('INSERT INTO presence VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)').run(roomFor(SHOP), 'client-old-1', 'Maya B', 'b', 'old work', '[]', Date.now());
  old.prepare('INSERT INTO decision VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('decision-old', roomFor(SHOP), 'a.ts', 'kept', 'Maya B', 'client-old-1', '', Date.now());
  old.close();
  chmodSync(db, 0o644);
  assert.equal((await command('people')).code, 0);
  const maya = await invite('maya', SHOP);
  const relay = await start();
  if (process.platform !== 'win32') assert.equal(statSync(db).mode & 0o777, 0o600);
  const a = await join1x(t, relay, { token: maya, clientId: 'client-old-1' });
  assert.deepEqual(a.first.decisions.map((d) => d.text), ['kept']);
  const zoe = await join1x(t, relay, { token: await invite('zoe', SHOP) });
  assert.deepEqual(zoe.first.peers.map((p) => [p.user, p.what]), [['maya', 'old work']]);
});

test('a real checkout gets in with an address and a secret given apart, and coop status says what a person can do', async (t) => {
  const { command, invite, relay: start } = folder(t);
  const world = await makeWorld({ 'a.txt': 'a\n' }, ['alice', 'bob']);
  const devs = [];
  t.after(async () => {
    for (const dev of devs) await dev.stop();
    world.cleanup();
  });
  const line = await invite('Alice', join(world.dir, 'origin.git'));
  const wrong = await invite('bob', SHOP);
  const relay = await start();
  const alice = developer('nickname', world.clones.alice, relay, line.split('#')[1]);
  const bob = developer('bob', world.clones.bob, relay, wrong.split('#')[1]);
  devs.push(alice, bob);
  for (const dev of devs) await dev.hook('SessionStart');
  const status = async (dev) => /^relay: +(.*)$/m.exec((await dev.coop('status')).stdout)?.[1] ?? '';
  const says = (dev, pattern) => waitFor(async () => pattern.test(await status(dev)), { what: `${pattern}` });
  await says(alice, /^connected/);
  assert.match((await alice.coop('status')).stdout, /^user: +Alice$/m, 'the name teammates see, not the one set here');
  assert.match((await alice.coop('who')).stdout, /^coop: Alice on feat\/alice, /);
  await says(bob, /your invite does not open this repository \(retrying; if this is your own fork of [^;]+; if this repository is your team's, ask whoever runs the relay to run `node ~\/\.coop\/coop-server\.cjs allow <the name you were invited under> --repo (\S+origin|<what the board: line says>)` there: this checkout then gets in by itself\)/);
  assert.match((await bob.hook('Stop', { session: 'later' })).json.systemMessage, /does not open this repository\. If this repository is not your team's, nothing is missing: .*`claude plugin disable coop@coop --scope local`/);
  await command('remove', 'alice');
  await says(alice, /your invite was removed \(retrying; ask whoever runs the relay for a new invite, set it/);
});

test('#434: two people swapped their invites: the way out that coop status gives works in a worktree too (#734), with a tool call between its steps', async (t) => {
  const { invite, relay: start } = folder(t);
  const world = await makeWorld({ 'a.txt': 'a\n' }, ['carol']);
  const secret = async (name) => (await invite(name, join(world.dir, 'origin.git'))).split('#')[1];
  const [theirs, own] = [await secret('Alice'), await secret('Carol')];
  const relay = await start();
  // Its .git is a file, and its client-id is in the clone that it belongs to.
  const tree = join(world.dir, 'tree');
  await git(world.clones.carol, 'worktree', 'add', '-q', '-b', 'feat/tree', tree, 'main');
  const swapped = developer('carol', tree, relay, theirs);
  const carol = developer('carol', tree, relay, own);
  t.after(async () => {
    await carol.coop('stop');
    world.cleanup();
  });
  const says = (dev, pattern) => waitFor(async () => pattern.test((await dev.coop('status')).stdout), { what: `${pattern}` });
  await swapped.hook('SessionStart');
  await says(swapped, /^relay: +connected/m);
  await carol.hook('SessionStart', { session: 'carol-2' });
  const wayOut = /first used with another person's invite \(to use it with yours: run rm "\$\(git (rev-parse --git-path coop\/client-id)\)", then run coop stop, then start a new session\)/;
  await says(carol, wayOut);
  const [, whereItIs] = wayOut.exec((await carol.coop('status')).stdout);
  const step = () => carol.hook('PreToolUse', { session: 'carol-2', tool: 'Bash', toolInput: { command: 'true' } });
  await step();
  rmSync(resolve(tree, (await git(tree, ...whereItIs.split(' '))).trim()));
  await step();
  await carol.coop('stop');
  await step();
  await carol.hook('SessionStart', { session: 'carol-3' });
  await says(carol, /^relay: +connected/m);
  assert.match((await carol.coop('status')).stdout, /^user: +Carol$/m);
});

test('refused connections are one line an hour for each person and reason, one for all strangers, without what they sent', async (t) => {
  const { db, command, invite, running } = folder(t);
  const [maya, zoe] = [await invite('Maya', SHOP), await invite('zoe', SHOP)];
  await command('remove', 'maya');
  const lines = [];
  const server = await startServer({ port: 0, host: '127.0.0.1', token: '', dbPath: db, offlineTtlMs: 3_600_000, log: (line) => lines.push(line) });
  running.push({ stop: () => server.close() });
  const relay = { url: `ws://127.0.0.1:${server.port}` };
  const { now } = Date;
  let later = 0;
  t.mock.method(Date, 'now', () => now() + later);
  const refused = () => lines.splice(0).filter((line) => !/^(join|leave) zoe /.test(line));
  refused();

  for (let i = 0; i < 3; i++) {
    assert.equal((await join1x(t, relay, { token: maya, user: 'Mallory' })).first.reason, 'removed');
    assert.equal((await join1x(t, relay, { token: zoe, repo: DOCS })).first.code, 'repository');
    for (const token of [`guess-${i}`, { toString: 1, valueOf: 1 }]) assert.equal((await join1x(t, relay, { token, user: 'Mallory' })).first.reason, 'unknown');
  }
  // Another reason for the same person is another line, also one that is not about their access; getting in is none.
  assert.equal((await join1x(t, relay, { token: zoe, v: 2 })).first.code, 'version');
  assert.equal((await join1x(t, relay, { token: zoe, clientId: '../' })).first.code, 'client');
  assert.equal((await join1x(t, relay, { token: zoe })).first.t, 'welcome');
  const said = refused();
  assert.deepEqual(said, ['refused Maya: auth (removed)', 'refused zoe: repository', 'refused someone unknown: auth (unknown)', 'refused zoe: version', 'refused zoe: client']);

  later = 61 * 60_000;
  await join1x(t, relay, { token: maya });
  await join1x(t, relay, { token: maya });
  assert.deepEqual(refused(), ['refused Maya: auth (removed), and 2 more since the last line like this']);
});

/** The relay still lets people in: it is the same process, and it answers. */
const stillUp = async (relay) => {
  assert.equal(relay.child.exitCode, null, relay.output());
  assert.equal(await (await fetch(relay.url.replace('ws', 'http') + '/health')).text(), 'ok');
};

test('a message with fields of the wrong type ends its own connection at most', async (t) => {
  const { invite, relay: start } = folder(t);
  const maya = await invite('maya', SHOP);
  const odd = { toString: 1, valueOf: 1 };
  const deep = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;
  const hello = { t: 'hello', v: 1, room: roomFor(SHOP), token: maya, clientId: 'client-odd-01', user: 'x' };
  for (const teamToken of ['', 'team']) {
    const relay = await start(teamToken);
    const token = teamToken || maya;
    for (const raw of [{ ...hello, token: odd }, { ...hello, token, room: odd }, { ...hello, token, clientId: odd }, { ...hello, token, user: odd, room: 1 }, { t: odd }, [], 1].map((m) => JSON.stringify(m)).concat(`{"t":"hello","v":1,"token":${deep}}`)) {
      const socket = new WebSocket(relay.url);
      const closed = new Promise((resolve) => socket.addEventListener('close', resolve));
      socket.addEventListener('open', () => socket.send(raw));
      await closed;
      await stillUp(relay);
    }
    const code = { id: 'request-0001', path: 'a.ts' };
    for (const message of [
      { t: 'overlap', path: 'a.ts', peerClientId: odd },
      { t: 'code-request', to: odd, ...code },
      { t: 'code-reply', to: odd, ...code },
    ]) {
      const client = await join1x(t, relay, { token });
      client.send(message);
      assert.equal((await client.next('error')).code, 'message', message.t);
      await stillUp(relay);
    }
    const client = await join1x(t, relay, { token });
    for (const message of [presence({ lights: [odd, 1, null, { path: odd, symbols: [odd] }], branch: odd, builtOn: odd, taking: odd }), { t: 'plan', title: odd, tasks: [odd], nodes: [odd] }, { t: 'note', id: odd, to: odd }, { t: 'decide', id: odd }, { t: 'undecide', id: odd }, { t: 'ack', ids: [odd] }, { t: 'code-reply', to: 'client-000001', ...code, under: [odd] }]) client.send(message);
    await client.settled();
    await relay.stop();
  }
});

test('a version that is no safe integer is not stored, and a database that holds one is usable again', async (t) => {
  const { db, invite, relay: start } = folder(t);
  const [maya, zoe] = [await invite('maya', SHOP), await invite('zoe', SHOP)];
  const plan = { t: 'plan', title: 'p', text: '', tasks: [], nodes: [], version: 2 ** 60 };
  let relay = await start();
  const z = await join1x(t, relay, { token: zoe });
  for (const version of [2 ** 60, -(2 ** 63), 1e300, 1.5]) {
    const a = await join1x(t, relay, { token: maya, clientId: 'client-big-01' });
    a.send(presence({ version, what: `v${version}` }));
    a.send(plan);
    assert.equal((await z.next('presence', (x) => x.peer.what === `v${version}`)).peer.version, 0);
    await a.settled();
  }
  await relay.stop();

  const old = new DatabaseSync(db);
  old.exec('UPDATE presence SET version = 1152921504606846976; UPDATE plan SET version = -9223372036854775807 - 1');
  old.close();
  relay = await start();
  const back = await join1x(t, relay, { token: zoe });
  assert.deepEqual([back.first.peers[0].version, back.first.plans[0].version], [0, 0]);
  assert.equal((await join1x(t, relay, { token: maya, clientId: 'client-big-01' })).first.t, 'welcome');
});

test('a failure in the database ends neither the relay nor its timers', async (t) => {
  const { db, invite, relay: start } = folder(t);
  const relay = await start();
  const a = await join1x(t, relay, { token: await invite('maya', SHOP) });
  const broken = new DatabaseSync(db);
  broken.exec('ALTER TABLE presence RENAME TO elsewhere; ALTER TABLE access RENAME TO people');
  a.send(presence());
  await waitFor(() => /a message was not handled.*no such table/.test(relay.output()) && /leaving the board failed/.test(relay.output()) && /removed people failed/.test(relay.output()), { what: 'the failures in the log' });
  await stillUp(relay);
  broken.exec('ALTER TABLE elsewhere RENAME TO presence; ALTER TABLE people RENAME TO access');
  broken.close();
  assert.equal((await join1x(t, relay, { token: await invite('zoe', SHOP) })).first.t, 'welcome');
});

test('a second relay does not start on the database of one that runs, and one that was killed leaves it free', async (t) => {
  const { db, invite, relay: start } = folder(t);
  const maya = await invite('maya', SHOP);
  const first = await start();
  const a = await join1x(t, first, { token: maya });
  const second = await run(process.execPath, [SERVER, '--port', '0', '--db', db], { env });
  assert.equal(second.code, 1);
  assert.match(second.stderr, TIME);
  assert.equal(second.stderr.replace(TIME, '').trim(), `coop-server: another relay already runs on ${db}: stop that one, or give this one a database of its own with --db`);
  // The commands go on beside it, and nobody was marked as gone.
  const zoe = await join1x(t, first, { token: await invite('zoe', SHOP) });
  assert.deepEqual(zoe.first.peers.map(({ clientId, online }) => [clientId, online]), [[a.clientId, true]]);

  first.child.kill('SIGKILL');
  await first.stop();
  assert.equal((await join1x(t, await start(), { token: maya })).first.t, 'welcome');
});

test('a relay whose clock is set back goes on reading everyone', async (t) => {
  const { db, running } = folder(t);
  const server = await startServer({ port: 0, host: '127.0.0.1', token: 'team', dbPath: db, offlineTtlMs: 3_600_000 });
  running.push({ stop: () => server.close() });
  const maya = await join1x(t, { url: `ws://127.0.0.1:${server.port}` }, { token: 'team' });
  maya.send(presence());
  await maya.settled();
  const { now } = Date;
  t.mock.method(Date, 'now', () => now() - 60 * 60_000);
  for (let version = 2; version < 14; version++) maya.send(presence({ version }));
  // Once for what had come before the relay slowed her down, once for what comes after.
  for (let i = 0; i < 2; i++) await maya.settled();
});

test('whoever left while the database could not be written is on the board as gone once it can', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { db, running } = folder(t);
  const lines = [];
  const server = await startServer({ port: 0, host: '127.0.0.1', token: 'team', dbPath: db, offlineTtlMs: 3_600_000, log: (line) => lines.push(line) });
  running.push({ stop: () => server.close() });
  const relay = { url: `ws://127.0.0.1:${server.port}` };
  const [maya, zoe] = [await join1x(t, relay, { token: 'team', user: 'maya' }), await join1x(t, relay, { token: 'team', user: 'zoe' })];
  const broken = new DatabaseSync(db);
  broken.exec('ALTER TABLE presence RENAME TO elsewhere');
  maya.send(presence());
  await waitFor(() => lines.some((line) => line.startsWith('leaving the board failed')), { what: 'maya to leave' });
  broken.exec('ALTER TABLE elsewhere RENAME TO presence');
  broken.close();
  t.mock.timers.tick(30_000);
  await zoe.next('presence', ({ peer }) => peer.user === 'maya' && !peer.online);
  assert.deepEqual((await join1x(t, relay, { token: 'team' })).first.peers.map(({ user, online }) => [user, online]), [['maya', false], ['zoe', true]]);
});

test('a web page does not get in, whatever relay it finds', async (t) => {
  const { relay: start } = folder(t);
  const relay = await start();
  for (const origin of ['https://example.com', `http://127.0.0.1:${relay.port}`, 'null']) {
    const page = new WebSocketClient(relay.url, { headers: { origin } });
    const [, response] = await new Promise((resolve, reject) => page.once('unexpected-response', (...answer) => resolve(answer)).once('open', () => reject(new Error(`${origin} got in`))));
    assert.equal(response.statusCode, 403);
    page.on('error', () => {}).terminate();
  }
  // Node's own WebSocket, which every checkout uses, names no page.
  assert.equal((await join1x(t, relay, { token: '' })).first.t, 'welcome');
});

test('one person cannot fill a board, and the others go on', async (t) => {
  const { db, invite, relay: start } = folder(t);
  const [maya, zoe] = [await invite('maya', SHOP), await invite('zoe', SHOP)];
  const relay = await start();
  const symbols = Array.from({ length: 24 }, () => 's'.repeat(120));
  const lights = Array.from({ length: 300 }, (_, i) => ({ path: `src/${i}.ts`, kind: 'edit', symbols }));
  const z = await join1x(t, relay, { token: zoe });
  let refused;
  for (let i = 0; i < 15 && !refused; i++) {
    const client = await join1x(t, relay, { token: maya });
    refused = client.got.find((m) => m.t === 'error');
    if (refused) break;
    client.send(presence({ lights }));
    await client.settled();
  }
  assert.equal(refused?.code, 'checkouts');
  assert.match(refused.message, /coop stop.*12 hours/);
  z.send(presence({ lights, what: 'mine' }));
  await z.settled();
  const other = await join1x(t, relay, { token: zoe });
  assert.ok(JSON.stringify(other.first).length < 12 * 1024 * 1024);

  // By number, however small, and with those that have left the board gone there is room again.
  const store = new DatabaseSync(db);
  store.exec("DELETE FROM presence WHERE user = 'maya'");
  const row = store.prepare("INSERT INTO presence (room, client_id, user, branch, what, lights, version, online, updated_at) VALUES (?, ?, 'maya', '', '', '[]', 0, 0, 0)");
  store.exec('BEGIN');
  for (let i = 0; i < 499; i++) row.run(roomFor(SHOP), `client-many-${i}`);
  store.exec('COMMIT');
  const last = await join1x(t, relay, { token: maya, clientId: 'client-many-last' });
  assert.equal(last.first.t, 'welcome');
  assert.equal((await join1x(t, relay, { token: maya })).first.code, 'checkouts');
  store.exec("DELETE FROM presence WHERE client_id = 'client-many-0'");
  store.close();
  assert.equal((await join1x(t, relay, { token: maya })).first.t, 'welcome');
});

test('#962: a page of Azure DevOps or of a Bitbucket Server is refused with the address to write', async (t) => {
  const { command } = folder(t);
  assert.equal((await command('invite', 'maya', '--repo', SHOP, '--address', ADDRESS)).code, 0);
  const before = (await command('people')).stdout;
  for (const [repo, write] of [
    ['https://dev.azure.com/acme/Web/_git/shop/pullrequest/12', 'write dev.azure.com/acme/web/shop\n'],
    ['https://acme.visualstudio.com/Web/_git/shop/commits', 'write dev.azure.com/acme/web/shop\n'],
    ['https://dev.azure.com/acme/_git/shop/pullrequest/12', 'write dev.azure.com/acme/shop/shop\n'],
    ['https://bitbucket.example.com/projects/SHOP/repos/cart/browse', 'write bitbucket.example.com/shop/cart\n'],
    ['https://dev.azure.com/acme/Web', 'not the address of a repository'],
    ['https://dev.azure.com/acme/Web/_workitems/edit/12', 'write it as in `git remote get-url origin`'],
    ['https://dev.azure.com/acme', 'not the address of a repository'],
  ]) {
    for (const cmd of [['invite', 'bob', '--repo', repo, '--address', ADDRESS], ['allow', 'maya', '--repo', repo]]) {
      const refused = await command(...cmd);
      assert.equal(refused.code, 1, `${cmd[0]}: ${repo}`);
      assert.ok(refused.stderr.includes(write), `${cmd[0]}: ${repo}: ${refused.stderr}`);
    }
  }
  assert.equal((await command('people')).stdout, before, 'nobody was added, and maya has no more repositories');
  // These are addresses of repositories, and still work.
  for (const [name, repo, board] of [
    ['ana', 'https://acme@dev.azure.com/acme/Web/_git/shop', 'dev.azure.com/acme/web/shop'],
    ['ben', 'git@ssh.dev.azure.com:v3/acme/Web/shop', 'dev.azure.com/acme/web/shop'],
    ['cy', 'https://dev.azure.com/acme/_git/shop', 'dev.azure.com/acme/shop/shop'],
    ['di', 'https://dev.azure.com/acme/Web/_git/shop?path=/src/cart.ts', 'dev.azure.com/acme/web/shop'],
    ['ed', 'dev.azure.com/acme/web/shop', 'dev.azure.com/acme/web/shop'],
    ['fay', 'https://bitbucket.example.com/scm/SHOP/cart.git', 'bitbucket.example.com/shop/cart'],
    ['gus', 'ssh://git@bitbucket.example.com:7999/shop/cart.git', 'bitbucket.example.com/shop/cart'],
  ]) {
    const ok = await command('invite', name, '--repo', repo, '--address', ADDRESS);
    assert.equal(ok.code, 0, `${repo}: ${ok.stderr}`);
    assert.ok(ok.stderr.includes(`  ${board}\n`), `${repo}: ${ok.stderr}`);
  }
});

test('a page of a repository on a host of one own is refused with the address to write', async (t) => {
  const { command } = folder(t);
  for (const page of ['pull/3', 'pulls/3/files', 'issues/12', 'tree/main/src', 'blob/main/README.md']) {
    const refused = await command('invite', 'bob', '--repo', `https://git.acme.com/acme/shop/${page}`, '--address', ADDRESS);
    assert.equal(refused.code, 1, page);
    assert.ok(refused.stderr.includes('write git.acme.com/acme/shop\n'), `${page}: ${refused.stderr}`);
  }
  // A GitLab of one's own has groups in groups.
  for (const [name, repo] of [['ana', 'git.acme.com/acme/web/apps/shop'], ['ben', 'git.acme.com/acme/web/issues']]) {
    const ok = await command('invite', name, '--repo', `https://${repo}`, '--address', ADDRESS);
    assert.equal(ok.code, 0, ok.stderr);
    assert.ok(ok.stderr.includes(`  ${repo}\n`), ok.stderr);
  }
});

test('a relay started by hand says what to do when --host is no address of this machine, or the port is not for this user', async (t) => {
  const { dir } = folder(t);
  const start = (...args) => run(process.execPath, [...args, '--invited-only', '--db', ':memory:'], { env });
  // No machine has 203.0.113.5: that network is kept for examples. Nor does a name that ends in .invalid lead anywhere.
  for (const host of ['203.0.113.5', 'relay.invalid']) {
    const tried = await start(SERVER, '--host', host, '--port', '0');
    assert.equal(tried.code, 1);
    assert.match(tried.stderr, TIME);
    assert.ok(tried.stderr.includes(`--host ${host} is not an address of this machine`), tried.stderr);
    assert.match(tried.stderr, /--host 0\.0\.0\.0.*`invite`.*--address/);
  }

  // Which ports are kept for an administrator differs by system, so Node's answers are played here.
  const refusing = (name, code) => {
    writeFileSync(join(dir, name), code);
    return ['--require', join(dir, name), SERVER];
  };
  const denied = (what, syscall) => `Object.assign(new Error('EACCES: permission denied, ${what}'), { code: 'EACCES', syscall: '${syscall}' })`;
  const port = await start(...refusing('port.cjs', `require('node:net').Server.prototype.listen = function () { process.nextTick(() => this.emit('error', ${denied('0.0.0.0:443', 'listen')})); return this; };`), '--host', '0.0.0.0', '--port', '443');
  assert.equal(port.code, 1);
  assert.match(port.stderr, TIME);
  assert.equal(port.stderr.replace(TIME, ''), 'coop-server: this user may not listen on port 443: choose another --port, 1024 or above\n');

  // The same code for the database is not about the port.
  const file = join(dir, 'kept.db');
  const database = await run(process.execPath, [...refusing('file.cjs', `const fs = require('node:fs'); const { openSync } = fs; fs.openSync = (path, ...rest) => { if (path === ${JSON.stringify(file)}) throw ${denied('open kept.db', 'open')}; return openSync(path, ...rest); };`), '--port', '0', '--invited-only', '--db', file], { env });
  assert.equal(database.code, 1);
  assert.equal(database.stderr.replace(TIME, ''), 'coop-server: EACCES: permission denied, open kept.db\n');
});

test('a whole git clone command, or curly quotes, is not taken for the address of a repository', async (t) => {
  const { command } = folder(t);
  assert.equal((await command('invite', 'maya', '--repo', SHOP, '--address', ADDRESS)).code, 0);
  const before = (await command('people')).stdout;
  for (const repo of ['git clone https://bitbucket.org/acme/shop.git', 'git clone git@bitbucket.org:acme/shop.git', '\u201chttps://github.com/acme/shop\u201d']) {
    for (const cmd of [['invite', 'bob', '--repo', repo, '--address', ADDRESS], ['allow', 'maya', '--repo', repo]]) {
      const refused = await command(...cmd);
      assert.equal(refused.code, 1, `${cmd[0]}: ${repo}`);
      assert.match(refused.stderr, /--repo is not the address of a repository/, repo);
    }
  }
  assert.equal((await command('people')).stdout, before, 'nobody was added, and maya has no more repositories');
  // These are addresses of repositories, and still work.
  for (const [name, repo, board] of [
    ['ana', 'https://dev.azure.com/acme/My Shop/_git/web', 'dev.azure.com/acme/my shop/web'],
    ['ben', '/srv/git/my shop.git', '/srv/git/my shop'],
    ['cy', ' https://bitbucket.org/acme/shop.git ', 'bitbucket.org/acme/shop'],
  ]) {
    const ok = await command('invite', name, '--repo', repo, '--address', ADDRESS);
    assert.equal(ok.code, 0, `${repo}: ${ok.stderr}`);
    assert.ok(ok.stderr.includes(`  ${board}\n`), `${repo}: ${ok.stderr}`);
  }
});

test('a relay does not start with a personal invite in COOP_TOKEN, which would let nobody in', async (t) => {
  const { db, invite, relay } = folder(t);
  const line = await invite('ana', SHOP);
  const secret = line.split('#')[1];
  for (const given of [
    { args: [], token: line },
    { args: ['--token', line], token: '' },
    { args: [], token: `"${line}"` },
  ]) {
    // A relay that starts all the same is ended after five seconds.
    const child = spawn(process.execPath, [SERVER, '--port', '0', '--db', db, ...given.args], {
      env: { ...process.env, ...env, COOP_TOKEN: given.token },
      timeout: 5000,
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.doesNotMatch(output, /listening on/);
    assert.equal(code, 1);
    assert.match(output, /COOP_TOKEN/);
    assert.ok(!output.includes(secret) && !output.includes(ADDRESS), 'the invite is not in the log');
  }

  // Management commands still work when COOP_TOKEN holds the caller's personal invite.
  const withInviteEnv = (...args) => run(process.execPath, [SERVER, ...args, '--db', db], { env: { ...env, COOP_TOKEN: line } });
  assert.equal((await withInviteEnv('invite', 'ben', '--repo', SHOP, '--address', ADDRESS)).code, 0);
  assert.equal((await withInviteEnv('allow', 'ben', '--repo', DOCS)).code, 0);
  assert.match((await withInviteEnv('people')).stdout, /ben/);
  assert.equal((await withInviteEnv('remove', 'ben')).code, 0);

  // An ordinary team token containing `#` continues to work.
  const started = await relay('team#token');
  assert.equal((await join1x(t, started, { token: 'team#token', user: 'ana' })).first.t, 'welcome');
});

test('#1057: a star in --repo is not taken for all the repositories of an owner', async (t) => {
  const { command } = folder(t);
  assert.equal((await command('invite', 'maya', '--repo', SHOP, '--address', ADDRESS)).code, 0);
  const before = (await command('people')).stdout;
  for (const repo of ['github.com/acme/*', 'https://github.com/acme/*', 'git@github.com:acme/*.git', 'github.com/acme/shop-*', 'gitlab.com/acme/tools/*', 'git.example.com/*', 'https://dev.azure.com/acme/proj/_git/*']) {
    for (const cmd of [['invite', 'bob', '--repo', repo, '--address', ADDRESS], ['allow', 'maya', '--repo', repo]]) {
      const refused = await command(...cmd);
      assert.equal(refused.code, 1, `${cmd[0]}: ${repo}`);
      assert.match(refused.stderr, /--repo takes one repository/, repo);
    }
  }
  // Also beside one that is right: all of them or none.
  assert.equal((await command('invite', 'bob', '--repo', SHOP, '--repo', 'github.com/acme/*', '--address', ADDRESS)).code, 1);
  assert.equal((await command('allow', 'maya', '--repo', DOCS, '--repo', 'github.com/acme/*')).code, 1);
  assert.equal((await command('people')).stdout, before, 'nobody was added, and maya has no more repositories');
  const two = await command('invite', 'bob', '--repo', SHOP, '--repo', 'github.com/acme/web', '--address', ADDRESS);
  assert.equal(two.code, 0, two.stderr);
  const local = await command('invite', 'cy', '--repo', '/srv/git/shop.git', '--address', ADDRESS);
  assert.equal(local.code, 0, local.stderr);
});

const STORE = 'github.com/acme/store';

test('move-repo: a renamed repository takes its board along while the relay runs', async (t) => {
  const { command, invite, relay, db } = folder(t);
  const ada = await invite('Ada', SHOP, DOCS, STORE);
  const ben = await invite('Ben', SHOP);
  const cal = await invite('Cal', STORE);
  const server = await relay();
  const source = await join1x(t, server, { token: ada });
  source.send(presence({ what: 'old cart' }));
  source.send({ t: 'plan', title: 'old plan', text: 'in progress', tasks: [], nodes: [], version: 1 });
  source.send({ t: 'decide', id: 'decision-1', node: 'src/cart.ts#total', text: 'Use cents.', commit: '' });
  assert.equal((await source.next('decided')).error, undefined);
  source.send({ t: 'note', id: 'note-0001', to: 'Ben', about: '', text: 'Check rounding.' });
  assert.equal((await source.next('sent')).error, undefined);

  const other = await join1x(t, server, { token: ada });
  other.send(presence({ what: 'another checkout' }));
  other.send({ t: 'plan', title: 'second plan', text: 'from shop', tasks: [], nodes: [], version: 1 });
  await other.settled();
  const existing = await join1x(t, server, { token: ada, repo: STORE, clientId: source.clientId });
  existing.send(presence({ what: 'new cart' }));
  existing.send({ t: 'plan', title: 'new plan', text: 'from store', tasks: [], nodes: [], version: 1 });
  existing.send({ t: 'decide', id: 'decision-2', node: 'src/cart.ts#tax', text: 'Include tax.', commit: '' });
  assert.equal((await existing.next('decided')).error, undefined);

  const moved = await command('move-repo', 'https://github.com/Acme/Shop.git', 'git@github.com:Acme/Store.git');
  assert.equal(moved.code, 0, moved.stderr);
  assert.match(moved.stdout, /git remote set-url/);
  assert.match(moved.stdout, /coop stop/);
  const after = await join1x(t, server, { token: ben, repo: STORE });
  assert.equal(after.first.t, 'welcome');
  assert.deepEqual(after.first.decisions.map((d) => d.text).sort(), ['Include tax.', 'Use cents.']);
  assert.deepEqual(after.first.notes.map((n) => n.text), ['Check rounding.']);
  assert.deepEqual(after.first.plans.map((p) => p.title).sort(), ['new plan', 'second plan']);
  const peers = new Map(after.first.peers.map((p) => [p.clientId, p]));
  assert.equal(peers.get(source.clientId).what, 'new cart');
  assert.equal(peers.get(source.clientId).online, true);
  assert.equal(peers.get(other.clientId).what, 'another checkout');
  assert.equal(peers.get(other.clientId).online, false);
  assert.equal((await join1x(t, server, { token: ada, repo: DOCS })).first.t, 'welcome');
  assert.equal((await join1x(t, server, { token: cal, repo: STORE })).first.t, 'welcome');
  assert.equal((await join1x(t, server, { token: ben })).first.code, 'repository');
  await waitFor(() => source.closed && other.closed, { what: 'old room to close' });
  await existing.settled();
  const database = new DatabaseSync(db, { readOnly: true });
  try {
    assert.deepEqual(JSON.parse(database.prepare("SELECT repos FROM access WHERE name = 'Ada'").get().repos), [STORE, DOCS]);
    for (const table of ['presence', 'plan', 'note', 'decision', 'left_board']) {
      assert.equal(database.prepare(`SELECT count(*) AS n FROM ${table} WHERE room = ?`).get(roomFor(SHOP)).n, 0);
    }
  } finally {
    database.close();
  }
});

test('move-repo: a team token moves the board without reopening the old room', async (t) => {
  const { command, relay } = folder(t);
  const token = 'team-test';
  const server = await relay(token);
  const a = await join1x(t, server, { token, user: 'Ada' });
  a.send({ t: 'decide', id: 'decision-1', node: 'a.js#f', text: 'Kept.', commit: '' });
  await a.next('decided');
  const result = await command('move-repo', SHOP, STORE);
  assert.equal(result.code, 0, result.stderr);
  await waitFor(() => a.closed, { what: 'disconnect from a moved team board' });
  assert.equal((await join1x(t, server, { token })).first.code, 'repository');
  const dest = await join1x(t, server, { token, repo: STORE });
  assert.deepEqual(dest.first.decisions.map((d) => d.text), ['Kept.']);
  assert.equal((await command('move-repo', STORE, SHOP)).code, 0);
  assert.equal((await join1x(t, server, { token })).first.t, 'welcome');
});

test('move-repo: invalid moves do not create a database or change invitations', async (t) => {
  const { command, dir, invite } = folder(t);
  assert.match((await command('--help')).stdout, /move-repo/);
  assert.equal((await command('move-repo', SHOP, STORE)).code, 1);
  assert.deepEqual(readdirSync(dir), []);
  await invite('Ada', SHOP);
  const before = (await command('people')).stdout;
  for (const args of [[], [SHOP], [SHOP, STORE, DOCS], [SHOP, 'bad'], [SHOP, 'https://github.com/acme/shop.git'], [DOCS, STORE]]) {
    assert.equal((await command('move-repo', ...args)).code, 1);
    assert.equal((await command('people')).stdout, before);
  }
  assert.equal((await command('move-repo', SHOP, STORE)).code, 0, 'an invitation alone is enough before the relay starts');
  assert.match((await command('people')).stdout, /acme\/store/);
  assert.equal((await command('allow', 'Ada', '--repo', SHOP)).code, 1, 'a stale address cannot be added back');
  assert.equal((await command('invite', 'Ben', '--repo', SHOP, '--address', ADDRESS)).code, 1);
});


test('move-repo: an error after the checkouts and notes rolls back the entire move', async (t) => {
  const { db, invite, command, relay } = folder(t);
  const ada = await invite('Ada', SHOP);
  const ben = await invite('Ben', SHOP);
  const server = await relay();
  const writer = await join1x(t, server, { token: ada });
  writer.send({ t: 'note', id: 'note-0002', to: 'Ben', about: '', text: 'Read once.' });
  assert.equal((await writer.next('sent')).error, undefined);
  writer.send({ t: 'decide', id: 'decision-3', node: 'a.js#f', text: 'Keep this.', commit: '' });
  assert.equal((await writer.next('decided')).error, undefined);
  const reader = await join1x(t, server, { token: ben });
  assert.equal(reader.first.notes.length, 1);
  reader.send({ t: 'ack', ids: ['note-0002'] });
  await reader.settled();
  await server.stop();

  const database = new DatabaseSync(db);
  try {
    database.prepare('INSERT INTO left_board VALUES (?, ?, ?)').run(roomFor(SHOP), 'gone-client', Date.now());
    database.exec("CREATE TRIGGER stop_move BEFORE UPDATE OF room ON decision BEGIN SELECT RAISE(ABORT, 'stop the move'); END");
    const snapshot = () => ['access', 'presence', 'decision', 'note', 'delivery', 'checkout', 'left_board'].map((table) => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    const failed = await command('move-repo', SHOP, STORE);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /stop the move/);
    assert.deepEqual(snapshot(), before);
    database.exec('DROP TRIGGER stop_move');
    const moved = await command('move-repo', SHOP, STORE);
    assert.equal(moved.code, 0, moved.stderr);
    assert.equal(database.prepare('SELECT room FROM left_board WHERE client_id = ?').get('gone-client').room, roomFor(STORE));
    assert.throws(() => database.prepare('INSERT INTO left_board VALUES (?, ?, ?)').run(roomFor(SHOP), 'stale-client', Date.now()), /moved/);
  } finally {
    database.close();
  }

  const reopened = await relay();
  const back = await join1x(t, reopened, { token: ben, repo: STORE, clientId: reader.clientId });
  assert.equal(back.first.t, 'welcome');
  assert.deepEqual(back.first.notes, [], 'an acknowledged note stays acknowledged after the move');
  assert.equal(back.first.decisions[0].text, 'Keep this.');
  assert.equal((await join1x(t, reopened, { token: ada, repo: STORE, clientId: reader.clientId })).first.code, 'client');
});

test('#1131: the relay names an IPv6 address in its log as one can write it in an invite', async (t) => {
  const { networkInterfaces } = await import('node:os');
  if (!Object.values(networkInterfaces()).flat().some((one) => one.address === '::1')) return t.skip('this machine has no IPv6');
  const { dir, running } = folder(t);
  const child = spawn(process.execPath, [SERVER, '--host', '::1', '--port', '0', '--db', join(dir, 'six.db')], { env: { ...process.env, ...env } });
  running.push({ stop: () => endProcess(child) });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const address = await waitFor(() => /listening on (\S+)/.exec(output)?.[1], { what: 'the relay to start' });
  assert.ok(URL.canParse(address), `${address} is no address`);
  assert.match(address, /^ws:\/\/\[::1\]:\d+$/);
  assert.equal(new URL(address).hostname, '[::1]');
  // What follows the address is as for 127.0.0.1.
  assert.match(output, /listening on ws:\/\/\[::1\]:\d+ \(this machine only: for teammates on your network, start it with --host 0\.0\.0\.0\)\n/);
});

test('an option that the relay does not have is named, and the help with it', async (t) => {
  const { command } = folder(t);
  // As today.
  assert.match((await command('invte', 'maya')).stderr, /^coop-server: unknown command invte: see --help\r?\n$/);

  for (const [args, option] of [[['people', '--json'], '--json'], [['invite', 'maya', '--repos', SHOP], '--repos'], [['people', '-n'], '-n'], [['--prot', '7667'], '--prot']]) {
    const { code, stderr } = await command(...args);
    assert.equal(stderr.replace(TIME, '').trimEnd(), `coop-server: unknown option ${option}: see --help`);
    assert.equal(code, 1);
  }
});
