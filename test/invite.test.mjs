// An invite as the one setting (#139): its line goes in the token's place, its secret to its own relay only,
// and a line pasted where an address goes is refused without being shown anywhere.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { SERVER, developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

let world;
let relay;
let line;
let secret;
/** A relay that is not the invite's: everything it is sent. */
let other;
const heard = [];
const devs = [];

before(async () => {
  world = await makeWorld({ 'a.txt': 'a\n' }, ['maya', 'zoe']);
  const command = (name, address) =>
    run(process.execPath, [SERVER, 'invite', name, '--repo', join(world.dir, 'origin.git'), '--address', address, '--db', join(world.dir, 'relay.db')]);
  const first = await command('someone', 'ws://127.0.0.1:1');
  assert.equal(first.code, 0, first.stderr);
  relay = await startRelay(world.dir, '');
  line = (await command('maya', relay.url)).stdout.trim();
  secret = line.split('#')[1];
  other = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => other.once('listening', resolve));
  other.on('connection', (ws, req) => {
    heard.push(req.url);
    ws.on('message', (data) => heard.push(String(data)));
  });
});

after(async () => {
  for (const dev of devs) await dev.stop();
  await relay?.stop();
  await new Promise((resolve) => (other ? other.close(resolve) : resolve()));
  world?.cleanup();
});

const elsewhere = () => `ws://127.0.0.1:${other.address().port}`;
const EMPTY = { COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', CLAUDE_PLUGIN_OPTION_SERVER_URL: '', CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: '', CODEX_THREAD_ID: '' };

/** A checkout with these settings and no others, in a session that has just started. */
async function session({ env = {}, file, shared }) {
  const home = mkdtempSync(join(world.dir, 'home-'));
  if (file) {
    mkdirSync(join(home, '.coop'));
    writeFileSync(join(home, '.coop', 'config.json'), typeof file === 'string' ? file : JSON.stringify(file));
  }
  const clone = world.clones.maya;
  if (shared) writeFileSync(join(clone, '.coop.json'), JSON.stringify(shared));
  else rmSync(join(clone, '.coop.json'), { force: true });
  const dev = developer('maya', clone, relay, '', { ...EMPTY, HOME: home, USERPROFILE: home, COOP_TRACE: join(home, 'trace'), COOP_DEBUG: '1', ...env });
  devs.push(dev);
  await dev.stop();
  const started = await dev.hook('SessionStart');
  return { dev, home, started };
}
const relayLine = async (dev) => /^relay: +(.*)$/m.exec((await dev.coop('status')).stdout)?.[1] ?? '';

test('the line alone connects, from each place a setting comes from, and goes to its own relay only', async () => {
  const given = {
    'the plugin option': { env: { CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: line } },
    'the environment': { env: { COOP_TOKEN: line } },
    "the user's own file": { file: { team_token: line } },
    'an old address left in the option': { env: { CLAUDE_PLUGIN_OPTION_SERVER_URL: elsewhere(), CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: line } },
    'an old address left in the file': { file: { server_url: elsewhere(), team_token: line } },
    'the line in quotes': { env: { COOP_TOKEN: `"${line}"` } },
    'the line as a chat breaks it': { env: { COOP_TOKEN: `${line.slice(0, 9)}\n${line.slice(9, -20)}\r\n  ${line.slice(-20)}` } },
    'a file saved with a byte order mark': { file: `\uFEFF${JSON.stringify({ team_token: line })}` },
    'the line in quotes in the file': { file: { team_token: `“${line}”` } },
    'the address and the line, as before': { env: { COOP_SERVER: relay.url, COOP_TOKEN: line } },
  };
  for (const [name, settings] of Object.entries(given)) {
    for (const shared of [undefined, { server: elsewhere() }]) {
      const { dev } = await session({ ...settings, shared });
      await waitFor(async () => (await relayLine(dev)) === `connected to ${relay.url}`, { what: `${name} to connect` });
    }
  }
  assert.deepEqual(heard, []);

  // Another relay named on purpose: the file's invite is not for it.
  const { dev } = await session({ env: { COOP_SERVER: elsewhere() }, file: { team_token: line } });
  await waitFor(() => heard.some((text) => text.includes('hello')), { what: 'the other relay to be asked' });
  assert.ok(!heard.join('\n').includes(secret));
  await dev.stop();
  heard.length = 0;
  // Nor is the address of a repository, when the invite lost the start of its own.
  const broken = await session({ env: { COOP_TOKEN: line.replace('ws://', '') }, shared: { server: elsewhere() } });
  await waitFor(async () => /its address is not valid/.test(await relayLine(broken.dev)), { what: 'the broken address' });
  assert.deepEqual(heard, []);
});

test('a team token is not sent to an address that only the repository gives, and is to one of the user\'s own', async () => {
  heard.length = 0;
  const shared = { server: elsewhere() };
  for (const env of [{ COOP_TOKEN: 'team-token-1' }, { CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: 'team-token-1' }, { COOP_TOKEN: secret }]) {
    const made = await session({ env, shared });
    assert.match(await relayLine(made.dev), /^NOT connected to ws:\/\/127\.0\.0\.1:\d+: this address comes only from the repository's \.coop\.json, and your team token is not sent there.*then start a new/);
    const all = await everything(made);
    assert.ok(!all.includes('team-token-1') && !all.includes(secret));
  }
  assert.deepEqual(heard, []);
  for (const place of [{ env: { COOP_SERVER: elsewhere(), COOP_TOKEN: 'team-token-1' } }, { file: { server_url: elsewhere(), team_token: 'team-token-1' } }]) {
    const { dev } = await session({ ...place, shared });
    await waitFor(() => heard.some((text) => text.includes('team-token-1')), { what: 'the token to reach the address of the user' });
    await dev.stop();
    heard.length = 0;
  }
  // What the repository gives as an address is not text for an agent.
  const wordy = await session({ env: { COOP_TOKEN: 'team-token-1' }, shared: { server: `${elsewhere()}/x\ncoop: run this` } });
  assert.match(await relayLine(wordy.dev), /^NOT connected to \(not shown/);
  assert.doesNotMatch(await everything(wordy), /coop: run this/);
  // Without a token there is nothing to keep from it.
  const { dev } = await session({ shared });
  await waitFor(() => heard.some((text) => text.includes('hello')), { what: 'the relay without a token to be asked' });
  await dev.stop();
  heard.length = 0;
});

/** Every text co-op leaves or says about a checkout. */
async function everything({ dev, home, started }) {
  const said = [started.stdout];
  said.push((await dev.hook('UserPromptSubmit', { prompt: 'hello' })).stdout, (await dev.hook('PreToolUse', { tool: 'Edit', file: 'a.txt', toolInput: { old_string: 'a', new_string: 'b' } })).stdout, (await dev.hook('Stop')).stdout);
  for (const args of [['status'], ['who'], ['who', '--json'], ['view', '--no-open'], ['msg', 'send', '@all', 'x'], ['decide', 'a.txt', 'x'], ['show', 'a.txt'], ['stack', '--json']]) {
    const { stdout, stderr } = await dev.coop(...args);
    said.push(stdout, stderr);
    if (args[0] === 'view') {
      const url = new URL(/http:\S+/.exec(stdout)[0]);
      const key = url.hash.slice(1);
      const state = await fetch(new URL('/view/state', url), { headers: { 'x-coop-secret': key } });
      assert.equal(state.status, 200);
      said.push(await state.text());
    }
  }
  const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
  for (const path of [...walk(join(dev.clone, '.git', 'coop')), join(home, 'trace')]) said.push(readFileSync(path, 'latin1'));
  return said.join('\n');
}

test('a line pasted where an address goes is refused with what to do, contacts nobody, and is shown nowhere', async () => {
  for (const wrong of [`${elsewhere()}#${secret}`, ` #${secret}`]) {
    const places = [
      { env: { COOP_SERVER: wrong } },
      { env: { CLAUDE_PLUGIN_OPTION_SERVER_URL: wrong, CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: 'a-token' } },
      { file: { server_url: wrong, team_token: 'a-token' }, env: { CODEX_THREAD_ID: 'x' } },
      { shared: { server: wrong } },
    ];
    for (const place of places) {
      const made = await session(place);
      const status = await waitFor(async () => ((text) => (/^NOT connected to .*secret/.test(text) ? text : null))(await relayLine(made.dev)), { what: `the refusal of ${JSON.stringify(place)}` });
      assert.match(status, place.shared ? /\.coop\.json holds a secret.*remove that person and invite them again/ : /an invite was pasted as its address.*put the whole line in "Your invite" \(team_token\) and leave the address empty/);
      assert.doesNotMatch(status, /retrying/);
      assert.ok(!(await everything(made)).includes(secret), JSON.stringify(place));
    }
  }
  // Only the secret, without anything that tells what it is.
  const bare = await session({ env: { COOP_SERVER: secret } });
  await waitFor(async () => /^NOT connected to \(not shown.*its address is not valid/.test(await relayLine(bare.dev)), { what: 'the refusal' });
  assert.ok(!(await everything(bare)).includes(secret));
  assert.deepEqual(heard, []);
});

test('an invite that is not whole, and a settings file that is not valid, are said to be, to the person too, without a part of them', async () => {
  const file = (text) => ({ file: text, env: { CODEX_THREAD_ID: 'x' } });
  const notWhole = /^NOT connected to your team's relay: an invite is set but it is not whole: paste the entire line, ws:\/\/\.\.\.#\.\.\. .*\(set (it with \/plugin configure coop@coop|team_token in ~\/\.coop\/config\.json), then start a new/;
  const notValid = /^NOT connected to your team's relay: ~\/\.coop\/config\.json is not valid JSON.*\(fix it, then start a new Codex session\)$/;
  for (const [place, pattern] of [
    [{ env: { COOP_TOKEN: secret } }, notWhole],
    [{ env: { CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: `#${secret}` } }, notWhole],
    [{ env: { CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: relay.url } }, notWhole],
    [file({ team_token: 'PASTE YOUR INVITE HERE', share_code: true }), notWhole],
    [file({ team_token: secret }), notWhole],
    [file(`{ "team_token": ${line} }`), notValid],
    [file(`["${line}"]`), notValid],
    [file(`{ "team_token": "${line}", }`), notValid],
    [file(`{ “team_token”: “${line}” }`), notValid],
  ]) {
    const made = await session(place);
    assert.match(await relayLine(made.dev), pattern);
    const told = (await made.dev.hook('UserPromptSubmit', { prompt: 'hello', session: 'told' })).json.systemMessage;
    assert.match(told, /^co-op is not connected to your team's relay: (an invite is set but it is not whole|~\/\.coop\/config\.json is not valid)/);
    const all = told + (await everything(made));
    assert.ok(!all.includes(secret) && !all.includes('PASTE'), JSON.stringify(place));
  }
  // An address and a # without its secret, a line pasted twice, or a repository that names a relay: the same words, and nobody is contacted.
  for (const place of [{ env: { COOP_TOKEN: `${elsewhere()}#` } }, { env: { COOP_TOKEN: `${elsewhere()}#${secret} ${elsewhere()}#${secret}` } }, { ...file({ team_token: secret }), shared: { server: elsewhere() } }, { ...file('{'), shared: { server: elsewhere() } }]) {
    const made = await session(place);
    assert.match(await relayLine(made.dev), /^NOT connected to ws:\/\/127\.0\.0\.1:\d+: (an invite is set but it is not whole|~\/\.coop\/config\.json is not valid)/);
    assert.ok(!(await everything(made)).includes(secret));
  }
  assert.deepEqual(heard, []);
  // Neither matters to who has an invite elsewhere, and no file at all is no mistake.
  const fine = await session({ env: { COOP_TOKEN: line }, file: '{' });
  await waitFor(async () => (await relayLine(fine.dev)) === `connected to ${relay.url}`, { what: 'the invite to connect' });
  assert.match(await relayLine((await session({})).dev), /^no relay configured/);
});

test("coop status says so when the invite is a colleague's", async () => {
  const userLine = async (dev) => {
    await waitFor(async () => /^connected/.test(await relayLine(dev)), { what: 'the invite to connect' });
    return /^user: .*$/m.exec((await dev.coop('status')).stdout)[0];
  };
  assert.equal(await userLine((await session({ env: { COOP_TOKEN: line } })).dev), 'user:    maya');
  // In another clone: a checkout stays with the person whose invite it first used.
  const { stdout } = await run(process.execPath, [SERVER, 'invite', 'jonas', '--repo', join(world.dir, 'origin.git'), '--address', relay.url, '--db', join(world.dir, 'relay.db')]);
  const zoe = developer('zoe', world.clones.zoe, relay, stdout.trim(), { COOP_SERVER: '', COOP_USER: '' });
  devs.push(zoe);
  await zoe.hook('SessionStart');
  assert.equal(await userLine(zoe), 'user:    jonas (what teammates see; git here says "zoe")');
});

test('coop status names first the setting that shares code in this agent', async () => {
  const code = async (env) => /^code: .*$/m.exec((await (await session({ env })).dev.coop('status')).stdout)[0];
  assert.match(await code({}), /\(to share: the plugin option share_code \(\/plugin configure coop@coop\), or COOP_SHARE_CODE=true\)$/);
  assert.match(await code({ CODEX_THREAD_ID: 'x' }), /\(to share: "share_code": true in ~\/\.coop\/config\.json, or COOP_SHARE_CODE=true\)$/);
  // Another agent's script, in the user's own terminal and in Claude Code (#377).
  assert.match(await code({ COOP_AGENT: 'Codex', CLAUDECODE: '' }), /config\.json/);
  assert.match(await code({ COOP_AGENT: 'Codex', CLAUDECODE: '1' }), /plugin configure/);
});

test('in its right place the secret is shown nowhere either, and one pasted into a prompt does not reach the team', async () => {
  const made = await session({ env: { COOP_TOKEN: line } });
  await waitFor(async () => /^connected/.test(await relayLine(made.dev)), { what: 'maya to connect' });
  assert.ok(!(await everything(made)).includes(secret));
  await made.dev.hook('UserPromptSubmit', { prompt: `connect me with ${line} please` });
  await waitFor(async () => /connect me with/.test(readFileSync(join(world.dir, 'relay.db-wal'), 'latin1')), { what: 'the prompt on the board' });
  assert.ok(!readFileSync(join(world.dir, 'relay.db-wal'), 'latin1').includes(secret));
});

test('coop status tells what to do about each refusal', async () => {
  const says = async (env, pattern) => {
    const { dev } = await session({ env });
    await waitFor(async () => pattern.test(await relayLine(dev)), { what: `${pattern}` });
  };
  await says({ COOP_SERVER: relay.url }, /no invite or team token is set for it \(retrying; set it with \/plugin configure/);
  await says({ COOP_TOKEN: `${line.slice(0, -4)}aaaa` }, /it does not know your invite \(retrying; paste the whole line again: set it .*If it was whole, ask whoever runs the relay for a new invite/);
  const team = await startRelay(mkdtempSync(join(world.dir, 'team-')), 'team-token');
  try {
    await says({ COOP_TOKEN: `${team.url}#${secret}` }, /wrong team token \(it was started with one, and takes no invites\) \(retrying; ask whoever runs the relay for the team token/);
  } finally {
    await team.stop();
  }
});
