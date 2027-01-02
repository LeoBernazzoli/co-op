// Which board a checkout is on, and who is told when it is on none (#120), end to end without Claude.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { COOP, developer, git, giveId, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'board-token';
const NOWHERE = { url: 'ws://127.0.0.1:9' };

let world;
let relay;
let empty;
const started = [];
const dev = (...args) => {
  const d = developer(...args);
  started.push(d);
  return d;
};

before(async () => {
  world = await makeWorld({ 'a.txt': 'a\n' }, ['dana', 'erin', 'finn', 'gina', 'hugo', 'dave', 'judy', 'kate', 'kate2']);
  relay = await startRelay(world.dir, TOKEN);
  empty = mkdtempSync(join(realpathSync(tmpdir()), 'coop-empty-'));
  await git(empty, 'init', '--quiet');
});

after(async () => {
  for (const d of started) await d.stop().catch(() => {});
  await relay?.stop();
  world?.cleanup();
  if (empty) rmSync(empty, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const line = async (d, name) => new RegExp(`^${name}: +(.*)$`, 'm').exec((await d.coop('status')).stdout)?.[1] ?? '';
const connected = (d) => waitFor(async () => (await line(d, 'relay')).startsWith('connected'), { what: `${d.name} to connect` });
const stateOf = (clone) => JSON.parse(readFileSync(join(clone, '.git', 'coop', 'daemon.json'), 'utf8'));

test('an ssh alias and a git short name lead to the same board, which status names', { skip: process.platform === 'win32' && 'the stand-in for ssh is a shell script' }, async () => {
  const { dana, erin } = world.clones;
  const bin = join(world.dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\n[ "$1" = -G ] || exit 1\ncase "$2" in work) echo "user git"; echo "hostname ssh.github.com";; *) echo "hostname $2";; esac\n');
  chmodSync(join(bin, 'ssh'), 0o755);
  const env = { PATH: `${bin}${delimiter}${process.env.PATH}` };
  await git(dana, 'remote', 'set-url', 'origin', 'git@work:Acme/widgets.git');
  await git(erin, 'remote', 'set-url', 'origin', 'gh:acme/Widgets');
  await git(erin, 'config', 'url.https://erin:hunter2@github.com/.insteadOf', 'gh:');
  const a = dev('dana', dana, relay, TOKEN, env);
  const b = dev('erin', erin, relay, TOKEN, env);
  await Promise.all([a.hook('SessionStart'), b.hook('SessionStart')]);
  await Promise.all([connected(a), connected(b)]);
  assert.equal(await line(a, 'board'), 'github.com/acme/widgets');
  assert.equal(await line(b, 'board'), 'github.com/acme/widgets');
  await waitFor(async () => (await a.who()).peers.some((peer) => peer.user === 'erin'), { what: 'dana to see erin' });
  assert.doesNotMatch(JSON.stringify(await b.who()) + readFileSync(join(erin, '.git', 'coop', 'daemon.log'), 'utf8'), /hunter2/);
});

test('the person, not the agent, is told once per session that the relay is not connected', async () => {
  const d = dev('finn', world.clones.finn, NOWHERE, TOKEN);
  await d.hook('SessionStart');
  await waitFor(async () => /cannot reach it/.test(await line(d, 'relay')), { what: 'the failed connection' });
  assert.deepEqual((await d.hook('UserPromptSubmit', { prompt: 'hello' })).json, {
    systemMessage: "co-op is not connected to your team's relay: cannot reach it. Your agent works on without it, and co-op connects by itself once it answers. For what to do, ask your agent for coop status",
  });
  assert.match((await d.coop('status')).stdout, /^help: +https:\S+#when-it-does-not-connect$/m);
  assert.equal((await d.hook('UserPromptSubmit', { prompt: 'again' })).stdout, '');
  assert.equal((await d.hook('Stop')).stdout, '');
  // A session whose only prompt came while the link was opening is told at the end of its turn.
  assert.match((await d.hook('Stop', { session: 'other' })).json.systemMessage, /not connected/);
  // Or during it, by the first tool call after the reason is known; not once more for its subagents.
  const call = { tool: 'Read', file: 'a.txt', toolResponse: {}, session: 'long' };
  assert.match((await d.hook('PostToolUse', { ...call, extra: { agent_id: 'sub' } })).json.systemMessage, /not connected/);
  assert.equal((await d.hook('PostToolUse', { ...call, extra: { agent_id: 'sub-2' } })).stdout, '');
  assert.equal((await d.hook('PostToolUse', call)).stdout, '');

  const local = dev('finn', world.clones.finn, { url: '' }, '');
  await local.hook('SessionStart');
  assert.match(await line(local, 'relay'), /^no relay configured/);
  assert.equal((await local.hook('UserPromptSubmit', { prompt: 'hello' })).stdout, '', 'nothing is missing without a relay');
});

test('an address without ws://, and a Node.js without WebSocket, are named as the reason', async () => {
  const d = dev('finn', world.clones.finn, { url: '192.168.1.5:7667' }, TOKEN);
  await d.hook('SessionStart');
  await waitFor(async () => (await line(d, 'relay')) === 'NOT connected to 192.168.1.5:7667: its address is not valid: the line you set must start with ws:// or wss://, with nothing before it (set it with /plugin configure coop@coop, then start a new Claude Code session)', { what: 'the bad address' });
  await d.stop();
  const env = { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, NODE_OPTIONS: '--no-experimental-websocket' };
  let said = '';
  await waitFor(async () => /this Node\.js has no WebSocket/.test((said = (await run(process.execPath, [COOP, 'status'], { cwd: world.clones.finn, env })).stdout)), { what: 'the missing WebSocket' }).catch((error) => assert.fail(`${error.message}, status said:\n${said}`));
});

test('#516: a git too old for coop restack is told at once, and a session with a newer one brings it', { skip: process.platform === 'win32' && 'the stand-ins for git are shell scripts' }, async () => {
  const [old, brew] = ['git-2.39', 'brew'].map((name) => join(world.dir, name));
  mkdirSync(old);
  mkdirSync(brew);
  writeFileSync(join(old, 'git'), `#!/bin/sh\nfor a; do [ "$a" = version ] && { echo "git version 2.39.5 (Apple Git-154)"; exit 0; }; done\nPATH="$REAL_PATH" exec git "$@"\n`, { mode: 0o755 });
  const env = { REAL_PATH: process.env.PATH, PATH: [old, process.env.PATH].join(delimiter) };
  const dave = dev('dave', world.clones.dave, relay, TOKEN, { ...env, PATH: brew + delimiter + env.PATH });
  await dave.hook('SessionStart');
  await connected(dave);
  const said = "coop restack, the last step for a branch built on a teammate's work, needs git 2.40 or newer, and co-op found git 2.39: install a newer one, then start a new session";
  assert.deepEqual((await dave.hook('UserPromptSubmit', { prompt: 'hello' })).json, { systemMessage: `co-op: ${said}.` });
  assert.equal((await dave.hook('UserPromptSubmit', { prompt: 'again' })).stdout, '');
  assert.equal(await line(dave, 'git'), said);
  assert.equal((await dave.coop('restack')).stderr, `coop: ${said}.\n`);

  const { pid } = stateOf(dave.clone);
  await dave.hook('SessionStart', { session: 'same-git' });
  assert.equal(stateOf(dave.clone).pid, pid, 'nothing to gain from another daemon');

  // As Homebrew does: a newer git, first on the same PATH.
  writeFileSync(join(brew, 'git'), '#!/bin/sh\nPATH="$REAL_PATH" exec git "$@"\n', { mode: 0o755 });
  await dave.hook('SessionStart', { session: 'new-git' });
  const newer = stateOf(dave.clone).pid;
  assert.notEqual(newer, pid);
  assert.equal(await line(dave, 'git'), '');
  assert.match((await dave.coop('restack')).stderr, /not built on a teammate's unmerged work/);
  assert.equal((await dave.hook('UserPromptSubmit', { session: 'new-git', prompt: 'hello' })).stdout, '');

  // Two sessions with two gits do not take the daemon from each other.
  await dev('dave', dave.clone, relay, TOKEN, env).hook('SessionStart', { session: 'old-git' });
  await dave.hook('SessionStart', { session: 'newer-git' });
  assert.equal(stateOf(dave.clone).pid, newer);

  // Nor is the one with the old git kept because it was too busy to answer the first question (#526).
  await dave.stop();
  await dev('dave', dave.clone, relay, TOKEN, env).hook('SessionStart', { session: 'old-git-again' });
  assert.match(await line(dave, 'git'), /found git 2\.39/);
  const busy = stateOf(dave.clone).pid;
  process.kill(busy, 'SIGSTOP');
  setTimeout(() => process.kill(busy, 'SIGCONT'), 500);
  await dave.hook('SessionStart', { session: 'newest' });
  assert.notEqual(stateOf(dave.clone).pid, busy);
  assert.equal(await line(dave, 'git'), '');
});

test('a repository with no origin and no commit joins once it has one', async () => {
  const d = dev('ivan', empty, relay, TOKEN);
  await d.hook('SessionStart');
  assert.match(await line(d, 'board'), /^none yet/);
  assert.match(await line(d, 'relay'), /: git names no origin and no commit here: the repository has none yet, or git refuses this folder, and then `git status` says why \(retrying\)$/);
  const { pid } = stateOf(empty);
  await git(empty, '-c', 'user.name=i', '-c', 'user.email=i@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'first');
  await connected(d);
  assert.match(await line(d, 'board'), /^first commit [0-9a-f]{12} \(this repository has no origin\)$/);
  assert.equal(stateOf(empty).pid, pid, 'the same daemon');
});

test('where git refuses to work, as in a folder of another user, that is what is said, and the board opens once it works', async () => {
  const { judy } = world.clones;
  // GitHub's machines allow every folder in the system's settings.
  const config = join(world.dir, 'judy.gitconfig');
  const refused = dev('judy', judy, relay, TOKEN, { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' });
  await refused.hook('SessionStart');
  // On a slow machine the prompt can come before co-op has asked git: then it is said at a later call.
  const said = await waitFor(async () => (await refused.hook('UserPromptSubmit', { prompt: 'x' })).json?.systemMessage, { what: 'why co-op is not connected' });
  assert.match(said, /^co-op is not connected to your team's relay: .*git refuses this folder, and then `git status` says why\./);
  assert.match(await line(refused, 'relay'), /git refuses this folder/);
  // What git tells the developer to do.
  await git(judy, 'config', '--file', config, 'safe.directory', '*');
  await connected(refused);
});

test('a copied checkout is another checkout; a moved one goes on', async () => {
  const { gina, hugo } = world.clones;
  const original = dev('gina', gina, relay, TOKEN);
  await original.hook('SessionStart');
  await connected(original);
  await original.hook('UserPromptSubmit', { prompt: 'rework a' });
  const id = (await original.who()).clientId;

  const copyDir = join(world.dir, 'gina-copy');
  cpSync(gina, copyDir, { recursive: true });
  // The copied lock looks like that of a daemon starting right now for a few seconds.
  utimesSync(join(copyDir, '.git', 'coop', 'daemon.lock'), new Date(0), new Date(0));
  const copy = dev('gina2', copyDir, relay, TOKEN);
  await copy.hook('PreToolUse', { tool: 'Read', file: 'a.txt' });
  await connected(copy);
  const copyId = (await copy.who()).clientId;
  assert.notEqual(stateOf(copyDir).pid, stateOf(gina).pid, 'a daemon of its own');
  assert.notEqual(copyId, id);
  await waitFor(async () => (await original.who()).peers.some((peer) => peer.clientId === copyId && peer.online), { what: 'the original to see the copy' });
  const seen = (await copy.who()).peers.find((peer) => peer.clientId === id);
  assert.equal(seen?.what, 'rework a');
  assert.equal((await original.who()).peers.find((peer) => peer.clientId === copyId).what, '', "the original's task is not the copy's");

  // The same place through a link is the same checkout, and a restart keeps the id.
  if (process.platform !== 'win32') {
    symlinkSync(copyDir, join(world.dir, 'link'));
    assert.equal((await dev('gina2', join(world.dir, 'link'), relay, TOKEN).who()).clientId, copyId);
  }
  await copy.stop();
  assert.equal((await copy.who()).clientId, copyId);

  // Moved while no daemon runs.
  const before = dev('hugo', hugo, relay, TOKEN);
  await before.hook('SessionStart');
  await connected(before);
  await before.stop();
  const there = join(world.dir, 'hugo-moved');
  // Windows keeps the folder of a process that has just ended busy for a moment.
  await waitFor(() => {
    try {
      renameSync(hugo, there);
      return true;
    } catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
      return false;
    }
  }, { what: 'the folder to be free' });
  started.splice(started.indexOf(before), 1);
  const moved = dev('hugo', there, relay, TOKEN);
  await moved.hook('SessionStart');
  await connected(moved);
});

test('a checkout copied to the same folder of another computer is a checkout of its own', async () => {
  // Two folders on this one: each notes that the id it finds was made for it, as the same path on two computers does.
  const both = [world.clones.kate, world.clones.kate2].map((clone) => {
    giveId(clone, 'copied-with-its-git');
    return dev('kate', clone, relay, TOKEN);
  });
  for (const one of both) await one.hook('SessionStart');
  const ids = await waitFor(async () => {
    const boards = [await both[0].who(), await both[1].who()];
    const sees = (board, other) => board.peers.some((peer) => peer.clientId === other.clientId && peer.online);
    return sees(boards[0], boards[1]) && sees(boards[1], boards[0]) && boards.map((board) => board.clientId);
  }, { what: 'each to see the other' });
  assert.notEqual(ids[0], ids[1]);
  // For good, not until the next start.
  for (const one of both) await one.stop();
  assert.deepEqual([(await both[0].who()).clientId, (await both[1].who()).clientId], ids);
});
