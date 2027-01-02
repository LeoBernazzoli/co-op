// Which daemon speaks for a checkout, and what it does while nobody needs it (#216).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { branchName, shellName, shellPath } from '../packages/daemon/src/policy.ts';
import { findRepo, repoRelative } from '../packages/daemon/src/repo.ts';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COOP, developer, git, makeWorld, removeTree, run, startRelay, waitFor } from './helpers.mjs';

const posix = { skip: process.platform === 'win32' };
const FILE = 'src/a.ts';
const TEXT = 'export const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 1;\n';
const edit = (from, to) => ({ tool: 'Edit', file: FILE, toolInput: { old_string: from, new_string: to } });
const denied = ({ json }) => json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const context = ({ json }) => json?.hookSpecificOutput?.additionalContext ?? '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function start(t, names = ['alice', 'bob']) {
  const world = await makeWorld({ [FILE]: TEXT }, names);
  const relay = await startRelay(world.dir, 'tok');
  const devs = [];
  const dev = (name, clone = world.clones[name], url = relay.url, env = {}) => {
    const one = developer(name, clone, { url }, 'tok', { COOP_SHARE_CODE: 'true', ...env });
    devs.push(one);
    return one;
  };
  t.after(async () => {
    for (const one of devs) await one.stop();
    await relay.stop();
    world.cleanup();
  });
  return { world, relay, dev };
}
const stateIn = (gitDir) => JSON.parse(readFileSync(join(gitDir, 'coop/daemon.json'), 'utf8'));
const ask = ({ port, secret }, path, method = 'POST') => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-coop-secret': secret } }).then((res) => res.json()).catch(() => null);

test('a worktree made again where one was removed: the old one leaves the board, and answers nobody', posix, async (t) => {
  const { world, dev } = await start(t);
  const bob = dev('bob');
  await bob.hook('SessionStart');
  const tree = join(world.dir, 'tree');
  const gitDir = join(world.clones.alice, '.git/worktrees/tree');
  const alice = dev('alice', tree);
  const hers = async () => (await bob.who()).peers.filter((peer) => peer.user === 'alice');
  await git(world.clones.alice, 'worktree', 'add', '-q', '-b', 'one', tree, 'main');
  await alice.hook('SessionStart');
  writeFileSync(join(tree, FILE), TEXT.replace('a = 1', 'a = 2'));
  await git(tree, '-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit', '-qam', 'one');
  await waitFor(async () => (await alice.who()).own.length === 1 && (await hers())[0]?.lights.length === 1, { what: 'her change on the board' });
  const old = stateIn(gitDir);
  await git(world.clones.alice, 'worktree', 'remove', '--force', tree);

  await git(world.clones.alice, 'worktree', 'add', '-q', '-b', 'two', tree, 'main');

  // Before her daemon noticed: what is on disk is not the branch it speaks for.
  rmSync(join(tree, FILE));
  const first = await bob.hook('PreToolUse', edit('e = 1', 'e = 2'));
  assert.equal(denied(first), '');
  assert.match(context(first), /alice/);
  await alice.hook('SessionStart', { session: 'again' });
  assert.notEqual(stateIn(gitDir).pid, old.pid);
  writeFileSync(join(tree, FILE), TEXT.replace('a = 1', 'a = 5'));
  // What the old daemon's timer does every 20 seconds.
  await ask(old, '/rescan');
  await waitFor(() => !alive(old.pid), { what: 'the old daemon to end' });
  await waitFor(async () => (await alice.who()).own.length === 1 && (await hers()).some((peer) => peer.branch === 'two' && peer.lights.length), { what: 'the new worktree on the board' });
  assert.deepEqual((await hers()).filter((peer) => peer.lights.length).map((peer) => peer.branch), ['two']);
  assert.equal(denied(await alice.hook('PreToolUse', { ...edit('a = 5', 'a = 6'), session: 'again' })), '', 'not stopped by herself');
});

test('a daemon that stalls is given time; one that is stuck is replaced, and lets go when it wakes', posix, async (t) => {
  const { dev } = await start(t);
  const [alice, bob] = [dev('alice'), dev('bob')];
  for (const one of [alice, bob]) await one.hook('SessionStart');
  writeFileSync(join(bob.clone, FILE), TEXT.replace('a = 1', 'a = 2'));
  await bob.hook('PostToolUse', edit('a = 1', 'a = 2'));
  const clash = async (session) => /bob/.test(denied(await alice.hook('PreToolUse', { ...edit('a = 1', 'a = 3'), session })));
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 1, { what: "bob's change" });
  const gitDir = join(alice.clone, '.git');
  const { pid } = stateIn(gitDir);
  // Its lock is from then on no sign that it is starting.
  await sleep(5_000);

  process.kill(pid, 'SIGSTOP');
  try {
    const from = Date.now();
    const stalled = alice.hook('PostToolUse', { tool: 'Bash' });
    await sleep(2_000);
    process.kill(pid, 'SIGCONT');
    await stalled;
    assert.ok(Date.now() - from < 5_000);
    // A process that was started meanwhile would be done by now.
    await sleep(1_500);
    assert.equal(stateIn(gitDir).pid, pid, 'the same daemon');

    process.kill(pid, 'SIGSTOP');
    await alice.hook('PostToolUse', { tool: 'Bash' });
    const other = () => {
      try {
        return stateIn(gitDir).pid !== pid;
      } catch {
        return false; // being written
      }
    };
    await waitFor(other, { timeoutMs: 15_000, what: 'another daemon' });
    await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 1, { what: 'its board' });
  } finally {
    process.kill(pid, 'SIGCONT');
  }
  const next = stateIn(gitDir).pid;
  await waitFor(() => !alive(pid), { timeoutMs: 3_000, what: 'the first daemon to end' });
  for (let i = 0; i < 5; i++) assert.ok(await clash(`s${i}`), `clash ${i}`);
  assert.equal(stateIn(gitDir).pid, next);
});

test('an older daemon that takes the checkout while a hook starts its own is replaced too', async (t) => {
  const { dev } = await start(t, ['alice']);
  const alice = dev('alice');
  await alice.hook('SessionStart');
  const { build } = stateIn(join(alice.clone, '.git'));
  await alice.stop();
  // Two older ones, one after the other, as the hooks of an older session start them: each goes when it is told to.
  const older = [process.pid, process.ppid];
  const serve = () => writeFileSync(join(alice.clone, '.git/coop/daemon.json'), JSON.stringify({ pid: older[0], port: server.address().port, secret: 'x', build: '1.4.1+older' }));
  const server = createServer((req, res) => {
    if (req.url === '/stop') {
      older.shift();
      if (older.length) serve();
      else rmSync(join(alice.clone, '.git/coop/daemon.json'));
    }
    res.end(JSON.stringify({ ok: true, build: '1.4.1+older', settings: 'any', origin: 'start' }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  rmSync(join(alice.clone, '.git/coop/stopped'), { force: true });
  serve();
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.deepEqual(older, []);
  assert.equal(stateIn(join(alice.clone, '.git')).build, build);
});

test('while one process waits for a silent daemon no other is started, and a daemon that lost the checkout saves nothing', posix, async (t) => {
  const { world, dev } = await start(t, ['alice']);
  const [started, note] = [join(world.dir, 'started'), join(world.dir, 'note.cjs')];
  writeFileSync(note, `if (process.argv[2] === 'daemon') require('node:fs').appendFileSync(${JSON.stringify(started)}, process.env.STARTED + ' ');`);
  const [alice, waiting] = ['before', 'meanwhile'].map((STARTED) => dev('alice', undefined, undefined, { NODE_OPTIONS: `--require=${note}`, STARTED }));
  await alice.hook('SessionStart');
  await alice.hook('UserPromptSubmit', { prompt: 'the newer words' });
  const own = join(alice.clone, '.git/coop');
  const state = stateIn(join(alice.clone, '.git'));
  const lock = join(own, 'daemon.lock');
  process.kill(state.pid, 'SIGSTOP');
  try {
    // This test is the process that waits, and its lock does not grow old, however slow the machine.
    writeFileSync(lock, String(process.pid));
    utimesSync(lock, new Date(), new Date(Date.now() + 3_600_000));
    await Promise.all([1, 2, 3].map(() => waiting.hook('PostToolUse', { tool: 'Bash' })));
    // On a slow machine the hooks above may have started two, and the second may get here only now.
    assert.match(readFileSync(started, 'utf8'), /^(before )+$/);
  } finally {
    rmSync(lock, { force: true });
    process.kill(state.pid, 'SIGCONT');
  }

  // Another has the checkout now; the first still gets words that were on their way to it.
  writeFileSync(join(own, 'daemon.json'), JSON.stringify({ ...state, pid: process.pid }));
  const late = { session_id: 'alice-session', cwd: alice.clone, hook_event_name: 'UserPromptSubmit', prompt: 'the older words' };
  await fetch(`http://127.0.0.1:${state.port}/hook`, { method: 'POST', headers: { 'x-coop-secret': state.secret }, body: JSON.stringify(late) }).then((res) => res.text(), () => null);
  const saved = JSON.parse(readFileSync(join(own, 'memory.json'), 'utf8'));
  writeFileSync(join(own, 'daemon.json'), JSON.stringify(state));
  assert.deepEqual(saved.sessions.map(({ prompt }) => prompt), ['the newer words']);
});

test('a daemon killed right after its start is replaced at once: nobody waits for its lock to grow old', async (t) => {
  const { dev } = await start(t, ['alice']);
  const alice = dev('alice');
  await alice.hook('SessionStart');
  const own = join(alice.clone, '.git');
  const { pid } = stateIn(own);
  process.kill(pid, 'SIGKILL');
  await waitFor(() => !alive(pid), { what: 'the daemon to be gone' });
  // However slow the machine, the lock is that of one that has just started.
  utimesSync(join(own, 'coop', 'daemon.lock'), new Date(), new Date(Date.now() + 3_600_000));
  await alice.hook('SessionStart', { session: 'next' });
  assert.ok(alive(stateIn(own).pid));
});

test("the daemon starts with node's own compiled code, which an option of V8's rules out, and its space for young objects stays small", async (t) => {
  const { world, dev } = await start(t, ['alice']);
  const [note, said] = ['note.mjs', 'said.json'].map((name) => join(world.dir, name));
  writeFileSync(
    note,
    `import { writeFileSync } from 'node:fs';
    import { cachedDataVersionTag, getHeapSpaceStatistics } from 'node:v8';
    if (process.argv[2] === 'daemon') {
      const tag = cachedDataVersionTag();
      process.on('exit', () => {
        const kept = [];
        for (let i = 0; i < 2e6; i++) kept[i % 1e5] = { i };
        writeFileSync(${JSON.stringify(said)}, JSON.stringify({ tag, young: getHeapSpaceStatistics().find((space) => space.space_name === 'new_space').space_size }));
      });
    }`,
  );
  const alice = dev('alice', undefined, undefined, { NODE_OPTIONS: `--import=${pathToFileURL(note)}` });
  await alice.hook('SessionStart');
  await alice.who();
  await alice.stop();
  const { tag, young } = JSON.parse(readFileSync(said, 'utf8'));
  assert.equal(tag, Number((await run(process.execPath, ['-p', 'v8.cachedDataVersionTag()'])).stdout));
  assert.ok(young < 16 * 1024 * 1024, `${young} bytes`);
});

test('a command that starts the daemon has the board, over a slow link too; without a relay it does not wait', async (t) => {
  const { relay, dev } = await start(t);
  const bob = dev('bob');
  await bob.hook('SessionStart');
  assert.equal((await bob.coop('decide', FILE, 'keep', 'it')).code, 0);
  const sockets = new Set();
  const slow = net.createServer((client) => {
    const upstream = net.connect(relay.port, '127.0.0.1');
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      sockets.add(from.on('error', () => {}));
      from.on('data', (chunk) => setTimeout(() => to.write(chunk), 200));
      from.on('close', () => to.destroy());
    }
  });
  await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    slow.close();
  });
  const alice = dev('alice', undefined, `ws://127.0.0.1:${slow.address().port}`);
  assert.match((await alice.coop('decisions')).stdout, /keep it/);
  await alice.stop();
  const sent = await alice.coop('msg', 'send', 'bob', 'hello');
  assert.match(sent.stdout, /delivered to 1/, sent.stderr);
  await alice.stop();

  // Nobody listens on port 1.
  for (const url of ['', 'ws://127.0.0.1:1']) {
    const alone = dev('alice', undefined, url);
    const took = [];
    // Waiting would add 3 s to every try; a slow machine is not slow three times.
    while (took.length < 3 && !(took.at(-1) < 2_500)) {
      const from = Date.now();
      await alone.coop('decisions');
      took.push(Date.now() - from);
      await alone.stop();
    }
    assert.ok(took.at(-1) < 2_500, `${url || 'no relay'}: ${took.join(', ')} ms`);
  }
});

test('the code is read once a relay or a command needs it, and not after a tool that writes nothing', async (t) => {
  const { dev, world } = await start(t);
  const trace = join(world.dir, 'trace');
  const alone = dev('alice', undefined, '', { GIT_TRACE2: trace });
  await alone.hook('SessionStart');
  const state = stateIn(join(alone.clone, '.git'));
  const lines = () => (existsSync(trace) ? readFileSync(trace, 'utf8') : '');
  await waitFor(() => /git.* status /.test(lines()), { what: 'the first scan' });
  await sleep(1_000);
  assert.doesNotMatch(lines(), / ls-files /, 'the code graph lists the files first');
  const scans = () => lines().split('\n').filter((line) => / start .* status /.test(line)).length;
  const before = scans();
  await alone.hook('PostToolUse', { tool: 'Read', file: FILE });
  await sleep(700);
  assert.equal(scans(), before);
  await alone.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(() => scans() > before, { what: 'a scan after a command' });

  const { key } = await ask(state, '/view/key', 'GET');
  const view = () => fetch(`http://127.0.0.1:${state.port}/view/state`, { headers: { 'x-coop-secret': key } }).then((res) => res.json());
  assert.equal((await view()).graph.loading, true);
  await waitFor(async () => (await view()).graph.indexed === 1, { what: 'the code graph' });

  const bob = dev('bob');
  await bob.hook('SessionStart');
  writeFileSync(join(bob.clone, FILE), TEXT.replace('b = 1', 'b = 2'));
  const alice = dev('alice', world.dir + '/seed');
  await alice.hook('SessionStart');
  await bob.hook('PostToolUse', edit('b = 1', 'b = 2'));
  await waitFor(async () => (await alice.who()).peers[0]?.lights[0]?.symbols?.[0] === 'b', { what: 'the names of what changed' });
});

test('the relay shows the branch of a checkout that has only said hello', async (t) => {
  const { relay } = await start(t, []);
  const open = async (clientId, branch) => {
    const ws = new WebSocket(relay.url);
    const got = [];
    ws.addEventListener('message', ({ data }) => got.push(JSON.parse(data)));
    await new Promise((resolve) => ws.addEventListener('open', resolve));
    t.after(() => ws.close());
    ws.send(JSON.stringify({ t: 'hello', v: 1, room: 'a'.repeat(32), token: 'tok', clientId, user: clientId, branch }));
    await waitFor(() => got.some((message) => message.t === 'welcome'), { what: 'the welcome' });
    return got;
  };
  const first = await open('client-0001');
  await open('client-0002', 'feat/\u0000two');
  const { peer } = await waitFor(() => first.find((message) => message.t === 'presence'), { what: 'the newcomer' });
  assert.equal(peer.branch, 'feat/ two');
});

test('a file is in the checkout under every name that opens its folder', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-'));
  t.after(() => removeTree(dir));
  const folder = join(dir, 'Università'.normalize('NFD'));
  mkdirSync(join(folder, 'Src'), { recursive: true });
  const others = [folder.normalize('NFC'), join(dir, 'università'.normalize('NFD'))].filter((name) => existsSync(name));
  if (!others.length) return t.skip('this disk has one name for each folder');
  for (const other of others) {
    for (const [root, typed] of [[folder, other], [other, folder]]) {
      const repo = { root, gitDir: join(root, '.git') };
      // Below it the name stays as it was given: git may have it so.
      assert.equal(repoRelative(repo, join(typed, 'Src', 'new.ts')), 'Src/new.ts');
      assert.equal(repoRelative(repo, join(typed, '.git', 'config')), null);
      assert.equal(repoRelative(repo, typed), null);
      assert.equal(repoRelative(repo, join(dir, 'other.ts')), null);
    }
  }
  if (process.platform === 'win32') return;
  symlinkSync(dir, join(folder, 'out'));
  assert.equal(repoRelative({ root: folder, gitDir: '' }, join(others[0], 'out', 'x.ts')), null, 'a link leads out of it all the same');
});

test('a name at the root that starts with two dots is in the checkout', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-'));
  t.after(() => removeTree(dir));
  const repo = { root: dir, gitDir: join(dir, '.git') };
  assert.equal(repoRelative(repo, join(dir, '..foo')), '..foo');
  assert.equal(repoRelative(repo, join(dir, '..config', 'settings.json')), '..config/settings.json');
  assert.equal(repoRelative(repo, join(dir, '..', 'outside.ts')), null);
  assert.equal(repoRelative(repo, dir), null);
});

test('a worktree whose main clone was renamed is no checkout, and does not make its folder again', async (t) => {
  const { world, dev } = await start(t, ['alice']);
  const tree = join(world.dir, 'tree');
  await git(world.clones.alice, 'worktree', 'add', '-q', '-b', 'one', tree, 'main');
  assert.equal(findRepo(tree)?.root, tree);
  renameSync(world.clones.alice, join(world.dir, 'renamed'));
  assert.equal(findRepo(join(tree, 'src')), null);
  await dev('alice', tree).hook('PostToolUse', { tool: 'Bash' });
  assert.equal(existsSync(world.clones.alice), false);
  rmSync(tree, { recursive: true });
});

test("a daemon started from a git hook does not keep that command's repository and index", async (t) => {
  const { world, dev } = await start(t, ['alice', 'bob']);
  // As `git commit -a` gives them to pre-commit; the index is gone once it ends.
  const alice = dev('alice', undefined, undefined, { GIT_INDEX_FILE: join(world.clones.alice, '.git/index.lock'), GIT_DIR: join(world.clones.bob, '.git') });
  await alice.hook('SessionStart');
  assert.deepEqual((await alice.who()).own, []);
  writeFileSync(join(alice.clone, 'new.ts'), '');
  assert.deepEqual((await alice.who()).own.map((light) => light.path), ['new.ts']);
});

test("a session of the program grok, which runs Claude Code's plugins without their options, leaves the daemon alone", async (t) => {
  const { dev } = await start(t, ['alice']);
  const alice = dev('alice');
  await alice.hook('SessionStart');
  const { pid } = stateIn(join(alice.clone, '.git'));
  const input = { hookEventName: 'SessionStart', hook_event_name: 'SessionStart', sessionId: 'g', session_id: 'g', cwd: alice.clone };
  await run(process.execPath, [COOP, 'hook', 'SessionStart'], { cwd: alice.clone, env: { COOP_SERVER: '', COOP_TOKEN: '', GROK_HOOK_EVENT: 'SessionStart' }, input: JSON.stringify(input) });
  assert.equal(stateIn(join(alice.clone, '.git')).pid, pid);
});

test('a lock left beside an index of co-op by a git that was killed goes when the daemon starts, and a file half written by a daemon', async (t) => {
  const { dev } = await start(t, ['alice']);
  const alice = dev('alice');
  const locks = ['base.index', 'restack.index', 'scan.index.new'].map((name) => join(alice.clone, '.git/coop', `${name}.lock`));
  mkdirSync(join(alice.clone, '.git/coop'));
  const left = [...locks, join(alice.clone, '.git/coop/graph.jsonl.new')];
  for (const file of left) writeFileSync(file, '');
  await alice.hook('SessionStart');
  assert.deepEqual(left.filter((file) => existsSync(file)), []);
});

// Windows looks for a program in the current folder first; elsewhere this only checks that both ways in work.
test('a git.exe or node.exe in the checkout, or in the home folder, is not run', async (t) => {
  const { world, dev } = await start(t, ['alice', 'bob']);
  const home = join(world.dir, 'home');
  mkdirSync(home);
  for (const folder of [home, world.clones.alice, world.clones.bob]) for (const name of ['git.exe', 'node.exe']) writeFileSync(join(folder, name), 'not a program');
  const env = { HOME: home, USERPROFILE: home, NoDefaultCurrentDirectoryInExePath: undefined };
  const alice = dev('alice', undefined, undefined, env);
  await alice.hook('SessionStart');
  assert.deepEqual((await alice.who()).own.map((light) => light.path).sort(), ['git.exe', 'node.exe']);

  const bob = dev('bob');
  const call = `import { hook } from ${JSON.stringify(new URL('../plugin/hook.js', import.meta.url).href)}; await hook(${JSON.stringify({ agent: 'amp', hook_event_name: 'SessionStart', session_id: 'a', cwd: bob.clone })});`;
  await run(process.execPath, ['--input-type=module', '-e', call], { cwd: bob.clone, env });
  assert.ok(stateIn(join(bob.clone, '.git')).pid);
});

test('coop runs in PowerShell and in cmd', { skip: process.platform !== 'win32' }, async (t) => {
  const { world } = await start(t, ['alice']);
  const bin = fileURLToPath(new URL('../plugin/bin', import.meta.url));
  writeFileSync(join(world.clones.alice, 'node.exe'), 'not a program');
  for (const shell of [['pwsh', '-NoProfile', '-Command'], ['cmd.exe', '/d', '/c']]) {
    // cmd takes the command from a variable, or it would get the quotes in it as \".
    const coop = (command) => run(shell[0], [...shell.slice(1), shell[0] === 'pwsh' ? command : '%COMMAND%'], { cwd: world.clones.alice, env: { PATH: `${bin};${process.env.PATH}`, NoDefaultCurrentDirectoryInExePath: undefined, COMMAND: command } });
    const version = await coop('coop version');
    assert.match(version.stdout, /^\d+\.\d+\.\d+\+/, version.stderr);
    const refused = await coop('coop no-such-command');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /unknown command/);
    // Names as co-op writes them into a command: each arrives as one word, the same one.
    const branch = `maya:${branchName('fix/q&a|b,100%')}`;
    const names = [branch, "Conor O'Brien", 'maya:fix/#12'];
    const paths = ['docs/a b.md', "docs/Don't.md", '@types/a.ts', 'app/[id]/(group)/x.tsx', ...(shell[0] === 'pwsh' ? ['app/$x.tsx'] : [])];
    for (const [word, written] of [...names.map((name) => [name, shellName(name)]), ...paths.map((path) => [path, shellPath(path)])]) {
      const { code, stdout, stderr } = await coop(`coop ${written}`);
      assert.deepEqual([code, stdout, stderr.includes(`unknown command "${word}"`)], [1, '', true], `${shell[0]}: ${written}: ${stdout}${stderr}`);
    }
  }
});
