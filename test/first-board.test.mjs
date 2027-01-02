// The call that starts the daemon comes before the relay's board (#201): an edit or `coop adopt` waits for it, for a moment and only then.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/a.ts';
const TEXT = [...'abcdefghi'].map((name) => `export const ${name} = 1;\n`).join('');
const EDIT = { tool: 'Edit', file: FILE, toolInput: { old_string: 'const a = 1;', new_string: 'const a = 3;' } };

/** A TCP proxy where everything takes `delay` ms each way, or that takes connections and never says anything. */
async function proxy(t, port, delay) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client.on('error', () => {}));
    if (!port) return;
    const upstream = net.connect(port, '127.0.0.1');
    sockets.add(upstream.on('error', () => {}));
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.on('data', (chunk) => setTimeout(() => to.write(chunk), delay));
      from.on('close', () => setTimeout(() => to.destroy(), delay));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { url: `ws://127.0.0.1:${server.address().port}` };
}

async function start(t, port, delay, slow = 0, more = {}) {
  const world = await makeWorld({ [FILE]: TEXT }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const env = { COOP_SHARE_CODE: 'true' };
  const bob = developer('bob', world.clones.bob, relay, 'tok', env);
  // As on a slow machine: each git takes that much longer.
  const bin = join(world.dir, 'bin');
  mkdirSync(bin);
  /** A git that does `first` before what it is asked, where that has `only` in it. Put in place whole: Linux writes into no program that runs. */
  const gitWith = (first, only = '') => {
    writeFileSync(join(bin, 'next'), `#!/bin/sh\ncase " $* " in *"${only}"*) ${first};; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
    renameSync(join(bin, 'next'), join(bin, 'git'));
  };
  const slowGit = (seconds, only) => gitWith(`sleep ${seconds}`, only);
  slowGit(slow);
  const alice = developer('alice', world.clones.alice, await proxy(t, port ?? relay.port, delay), 'tok', { ...env, ...(slow ? { PATH: `${bin}:${process.env.PATH}` } : {}), ...more });
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  await bob.hook('SessionStart');
  writeFileSync(join(bob.clone, FILE), TEXT.replace('const a = 1;', 'const a = 2;'));
  await waitFor(async () => (await bob.who()).connected && (await bob.who()).own.length === 1, { what: 'bob on the board' });
  return { alice, bob, gitWith, slowGit };
}

test('the first edit after the daemon starts is tried against a board that takes a moment to come', async (t) => {
  const { alice } = await start(t, undefined, 30);
  for (let i = 0; i < 3; i++) {
    const { json } = await alice.hook('PreToolUse', { ...EDIT, session: `s${i}` });
    assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny', `start ${i}`);
    await alice.stop();
  }
  const adopted = await alice.coop('adopt', FILE, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
});

test('the first edit after this machine slept is tried against the board of the link opened again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-slept-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const slept = join(dir, 'slept');
  const clock = `import { existsSync } from 'node:fs'; const now = Date.now; Date.now = () => now() + (existsSync(${JSON.stringify(slept)}) ? 8 * 3_600_000 : 0);`;
  const { alice } = await start(t, undefined, 200, 0, { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(clock)}` });
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers?.length === 1, { what: 'bob on the board of alice' });
  writeFileSync(slept, '');
  await waitFor(() => /slept or its clock was set/.test(readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8')), { what: 'the sleep to be noticed' });
  assert.equal((await alice.hook('PreToolUse', EDIT)).json?.hookSpecificOutput?.permissionDecision, 'deny');
});

/** A file of alice's that uses what bob changes, and an edit of it. */
const USES = { tool: 'Edit', file: 'src/b.ts', toolInput: { old_string: '=> a', new_string: '=> a + 1' } };
async function usesIt({ alice, bob }) {
  writeFileSync(join(alice.clone, USES.file), "import { a } from './a';\nexport const twice = () => a;\n");
  await waitFor(async () => (await bob.who()).own[0]?.symbols?.join() === 'a', { what: "the name of bob's change" });
}

async function undo({ bob }) {
  writeFileSync(join(bob.clone, FILE), TEXT);
  await waitFor(async () => (await bob.who()).own.length === 0, { what: "bob's change undone" });
}

test('the edit that starts the daemon is told that a teammate changes what it uses: it waits for the code to be read', async (t) => {
  const both = await start(t, undefined, 30);
  await usesIt(both);
  for (let i = 0; i < 3; i++) {
    const { stdout } = await both.alice.hook('PreToolUse', { ...USES, session: `s${i}` });
    assert.match(stdout, /uses `a` in src\/a\.ts \(bob\), which/, `start ${i}`);
    await both.alice.stop();
  }
  await undo(both);
  assert.equal((await both.bob.coop('decide', `${FILE}#a`, 'Stays a number.')).code, 0);
  assert.match((await both.alice.hook('PreToolUse', USES)).stdout, /decision about `a` in src\/a\.ts, which `twice` uses/);
});

for (const [what, more, before] of [
  ['longer than its hook has', { COOP_TRIAL_WAIT_MS: '1200' }],
  ['when the code is not read at all', { COOP_GRAPH: 'off' }],
  ['when nobody else has unmerged work', {}, undo],
  ['when it is read', {}, async ({ alice }) => {
    await alice.hook('SessionStart');
    await waitFor(async () => (await alice.who()).graph.indexed === 2, { what: 'the code graph' });
  }],
]) {
  test(`an edit does not wait for the code ${what}`, { skip: process.platform === 'win32' }, async (t) => {
    const both = await start(t, undefined, 0, 0.01, more);
    await usesIt(both);
    await before?.(both);
    // The list of the files to read does not come: the tests let an edit wait 8 seconds, users 1.2.
    both.slowGit(20, ' --cached --others ');
    const from = Date.now();
    const { stdout } = await both.alice.hook('PreToolUse', USES);
    assert.ok(Date.now() - from < 5_000, `${Date.now() - from} ms`);
    assert.equal(/uses `a`/.test(stdout), what === 'when it is read', stdout);
  });
}

test('a relay that never answers holds up the call that started the daemon, and no later one', async (t) => {
  const { alice } = await start(t, 0, 0, 0, { COOP_FIRST_BOARD_MS: '500' });
  assert.equal((await alice.hook('PreToolUse', EDIT)).json, null);
  const { port, secret } = JSON.parse(readFileSync(join(alice.clone, '.git/coop/daemon.json'), 'utf8'));
  const body = JSON.stringify({ session_id: 's', cwd: alice.clone, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(alice.clone, FILE), ...EDIT.toolInput } });
  const took = [];
  for (let i = 0; i < 3; i++) {
    const from = Date.now();
    assert.equal((await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', headers: { 'x-coop-secret': secret }, body })).status, 200);
    took.push(Date.now() - from);
  }
  assert.ok(Math.min(...took) < 200, `later calls took ${took} ms`);
  assert.match((await alice.coop('adopt', FILE, '--from', 'bob')).stderr, /not connected to the relay/);
});

test('what a daemon is asked before it has read its configuration waits for it: nothing is called switched off or not configured', { skip: process.platform === 'win32' }, async (t) => {
  const { alice } = await start(t, undefined, 30, 0.2);
  const { json } = await alice.hook('PreToolUse', EDIT);
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
  await alice.stop();
  assert.equal((await alice.coop('decisions')).stdout, 'No decisions recorded in this repository.\n');
  await alice.stop();
  const adopted = await alice.coop('adopt', FILE, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
});

test('an edit does not wait for a configuration longer than its hook has', { skip: process.platform === 'win32' }, async (t) => {
  // Two git calls in a row, at least, before the configuration is known: 10 seconds. The other tests let a trial take 8, here it is as for users.
  const { alice } = await start(t, undefined, 0, 5, { COOP_TRIAL_WAIT_MS: '1200' });
  const from = Date.now();
  assert.equal((await alice.hook('PreToolUse', EDIT)).json, null);
  assert.ok(Date.now() - from < 5_000, `${Date.now() - from} ms`);
});

test("the first edit after the daemon starts is not stopped for a teammate's lines that were taken, also when git is slow to say where the branch left main", { skip: process.platform === 'win32' }, async (t) => {
  const { alice, slowGit } = await start(t, undefined, 0, 0.01);
  assert.equal((await alice.coop('adopt', FILE, '--from', 'bob')).code, 0);
  await alice.stop();
  slowGit(1, ' merge-base ');
  const { json, stdout } = await alice.hook('PreToolUse', { ...EDIT, toolInput: { old_string: 'const a = 2;', new_string: 'const a = 3;' } });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, undefined, stdout);
});

test('before the first scan is over, a file built on a teammate\'s version is taken for that, and one that git has put back is not', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, slowGit } = await start(t, undefined, 0, 0.01);
  assert.equal((await alice.coop('adopt', FILE, '--from', 'bob')).code, 0);
  await alice.stop();
  // The scan that the edit starts does not end while this runs.
  slowGit(10, ' status ');
  const mine = TEXT.replace('const a = 1;', 'const a = 3;');
  const before = await alice.hook('PreToolUse', { ...EDIT, toolInput: { old_string: 'const a = 2;', new_string: 'const a = 3;' } });
  assert.equal(before.json?.hookSpecificOutput?.permissionDecision, undefined, before.stdout);
  writeFileSync(join(alice.clone, FILE), mine);
  const after = await alice.hook('PostToolUse', { tool: 'Write', file: FILE, toolInput: { content: mine } });
  assert.doesNotMatch(after.stdout, /would not merge/);
  const read = await alice.hook('PreToolUse', { tool: 'Read', file: FILE });
  assert.doesNotMatch(read.stdout, /not include their work/);
  await alice.stop();
  // Taken again, as bob went on: what git puts back is the file as it was before the first time.
  slowGit(0);
  writeFileSync(join(bob.clone, FILE), readFileSync(join(bob.clone, FILE), 'utf8').replace('const i = 1;', 'const i = 2;'));
  await bob.who();
  await waitFor(async () => /const i = 2;/.test((await alice.coop('adopt', FILE, '--from', 'bob'), readFileSync(join(alice.clone, FILE), 'utf8'))), { what: "bob's next version" });
  await alice.stop();
  slowGit(10, ' status ');
  await git(alice.clone, 'checkout', '--', FILE);
  const { json } = await alice.hook('PreToolUse', { ...EDIT, session: 'put back' });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('before the first scan is over, a file whose taken version came in with main is not taken for one built on it', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, slowGit } = await start(t, undefined, 0, 0.01);
  assert.equal((await alice.coop('adopt', FILE, '--from', 'bob')).code, 0);
  await alice.stop();
  const change = (dev, name) => writeFileSync(join(dev.clone, FILE), readFileSync(join(dev.clone, FILE), 'utf8').replace(`const ${name} = 1;`, `const ${name} = 2;`));
  change(bob, 'i');
  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
  await git(bob.clone, 'checkout', '-qb', 'feat/next');
  change(bob, 'e');
  await waitFor(async () => (await bob.who()).own[0]?.symbols?.join() === 'e', { what: "bob's next change" });
  slowGit(10, ' status ');
  const { json, stdout } = await alice.hook('PreToolUse', { ...EDIT, toolInput: { old_string: 'const i = 2;', new_string: 'const i = 3;' } });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, undefined, stdout);
});

test('a conflict that git found is told also when git never answers what more it is asked for (#425)', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, slowGit } = await start(t, undefined, 0, 0.01);
  const change = (names, to) => names.reduce((text, name) => text.replace(`const ${name} = 1;`, `const ${name} = ${to};`), TEXT).replace('e = 1', 'e = 5');
  writeFileSync(join(bob.clone, FILE), change(['a', 'c', 'i'], 2));
  writeFileSync(join(alice.clone, FILE), change(['c'], 3));
  await waitFor(async () => (await bob.who()).own[0]?.symbols?.length === 4 && (await alice.who()).peers[0]?.lights[0]?.symbols?.length === 4, { what: 'all of his changes on her board' });
  // How the two collide, then the second trial: only this long is waited for either. `a` is within three lines of the open conflict, `i` is not, and `e`, near it, both changed alike.
  for (const [held, names, said] of [[' --diff3 ', ['a', 'e', 'i'], /: 1 conflict added/], [' --theirs ', ['a', 'i'], /: 1 conflict added[^]*no placement of this edit merges/],
    // Nothing of what more it is asked: never that the edit adds none.
    [' --ours ', ['a', 'e'], /"additionalContext".*it is not known yet whether this edit adds a conflict/]]) {
    slowGit(10, held);
    const stops = await Promise.all(names.map((name) => alice.hook('PreToolUse', { ...EDIT, session: held + name, toolInput: { old_string: `const ${name} = ${name === 'e' ? 5 : 1};`, new_string: `const ${name} = 3;` } })));
    for (const { json, stdout } of stops) assert.match(json?.hookSpecificOutput?.permissionDecisionReason ?? stdout, said, held);
  }
});

test('a conflict is told also when git takes a second to say which files have a filter', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, slowGit } = await start(t, undefined, 0, 0.01);
  await alice.hook('SessionStart');
  await waitFor(async () => { const { peers, graph } = await alice.who(); return peers[0]?.lights.length === 1 && graph.indexed === 1; }, { what: "bob's change and the code graph" });
  // The trial of her change starts 400 ms after it is seen.
  slowGit(1, ' check-attr ');
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  await waitFor(async () => /would not merge with bob's/.test((await alice.hook('PostToolUse', { tool: 'Bash' })).json?.hookSpecificOutput?.additionalContext), { what: 'alice to hear of the conflict' });
});

/** A git that does not answer what has `only` in it, until it is let go. */
function silentGit(bob, gitWith, only) {
  const hold = join(bob.clone, '../hold');
  writeFileSync(hold, '');
  gitWith(`while [ -e '${hold}' ]; do sleep 0.05; done`, only);
  return () => rmSync(hold, { force: true });
}

for (const [what, only, hers, his] of [
  // His version is there: how git merges the file is asked next.
  ['a merge with what he deleted', ' -z merge ', (alice) => writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;')), (bob) => rmSync(join(bob.clone, FILE))],
  // The name she imports is gone there: whether the file is here as on main is asked next.
  ['a file that imports what he took out', ` cat-file blob `, (alice) => writeFileSync(join(alice.clone, 'src/new.ts'), "import { b } from './a';\nexport const n = b;\n"), (bob) => writeFileSync(join(bob.clone, FILE), TEXT.replace('export const b = 1;\n', ''))],
]) {
  test(`the end of a turn says what it has when git never answers about ${what}`, { skip: process.platform === 'win32' }, async (t) => {
    const { alice, bob, gitWith } = await start(t, undefined, 0, 0.01);
    await alice.hook('SessionStart');
    const board = async () => { const { peers, graph } = await alice.who(); return graph.indexed === 1 && peers[0]?.version; };
    const before = await waitFor(board, { what: 'the board and the code graph' });
    his(bob);
    await bob.hook('UserPromptSubmit', { prompt: 'x' });
    await waitFor(async () => (await board()) > before, { what: 'his change' });
    const answer = silentGit(bob, gitWith, only);
    t.after(answer);
    hers(alice);
    await waitFor(async () => (await alice.who()).own.length === 1, { what: 'her change' });
    await bob.coop('msg', 'send', 'alice', 'the build is red');
    assert.match((await alice.hook('Stop')).json?.reason ?? '', /the build is red/);
    // What was not found in time is still to be told.
    answer();
    await waitFor(async () => /src\/a\.ts/.test((await alice.hook('Stop')).json?.reason), { what: 'the rest' });
  });
}

/** Alice as her hooks have it once her daemon knows bob's change and has read the code, with the waits that users have. `delay`: of her link to the relay, and then her git is as it is. */
async function settledIn(t, delay = 0) {
  const both = await start(t, undefined, delay, delay ? 0 : 0.01, { COOP_TRIAL_WAIT_MS: '1200' });
  await both.alice.hook('SessionStart');
  await waitFor(async () => { const { peers, graph } = await both.alice.who(); return peers[0]?.lights[0]?.symbols && graph.indexed >= 1; }, { what: "bob's change and the code graph" });
  return both;
}

test('before an edit, what is known is told when git never answers about what it imports: the rest is told at the end of the turn', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, gitWith } = await settledIn(t);
  writeFileSync(join(bob.clone, FILE), TEXT.replace('export const b = 1;\n', ''));
  await bob.who();
  await waitFor(async () => (await alice.who()).peers[0]?.lights[0]?.symbols?.includes('b'), { what: 'his change' });
  await bob.coop('msg', 'send', 'alice', 'the build is red');
  const answer = silentGit(bob, gitWith, ' cat-file blob ');
  t.after(answer);
  const content = "import { b } from './a';\nexport const n = b;\n";
  const { stdout } = await alice.hook('PreToolUse', { tool: 'Write', file: 'src/new.ts', toolInput: { content } });
  assert.match(stdout, /the build is red/);
  assert.doesNotMatch(stdout, /no longer has/);
  writeFileSync(join(alice.clone, 'src/new.ts'), content);
  answer();
  await waitFor(async () => /no longer has/.test((await alice.hook('Stop')).json?.reason), { what: 'the rest' });
});

test('a decision is told before an edit also when git never says how old it is', { skip: process.platform === 'win32' }, async (t) => {
  const both = await settledIn(t);
  const { alice, bob, gitWith } = both;
  await undo(both);
  assert.equal((await bob.coop('decide', `${FILE}#a`, 'Stays a number.')).code, 0);
  await waitFor(async () => /Stays a number/.test((await alice.coop('decisions')).stdout), { what: 'the decision' });
  // Another commit than the one that list asked about.
  await git(alice.clone, 'commit', '-q', '--allow-empty', '-m', 'next');
  t.after(silentGit(bob, gitWith, ' rev-list --count '));
  assert.match((await alice.hook('PreToolUse', EDIT)).stdout, /decision about `a` in src\/a\.ts[^]*Stays a number/);
});

/** Her hook waits a tenth of a second and bob's version takes six to come: nobody hears the answer. */
async function unheard({ alice }) {
  const hasty = developer('alice', alice.clone, { url: 'ws://127.0.0.1:1' }, 'tok', { COOP_TRIAL_WAIT_MS: '1' });
  assert.equal((await hasty.hook('PreToolUse', EDIT)).stdout, '');
  await waitFor(() => readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8').includes('did not wait for its answer'), { what: 'the answer' });
}

test('an answer that comes after its hook has gone does not count as told: the next hook works it out again, and once', async (t) => {
  const both = await settledIn(t, 300);
  const { alice, bob } = both;
  await bob.coop('msg', 'send', 'alice', 'the build is red');
  await waitFor(async () => (await alice.who()).notes.length === 1, { what: 'the note' });
  await unheard(both);
  assert.equal((await alice.hook('PreToolUse', EDIT)).json?.hookSpecificOutput.permissionDecision, 'deny');
  // A note goes with the call that is let through.
  const through = (await alice.hook('PreToolUse', EDIT)).stdout;
  assert.match(through, /the build is red/);
  assert.doesNotMatch(through, /"deny"/);
  assert.doesNotMatch((await alice.hook('PreToolUse', EDIT)).stdout, /"deny"|the build is red/);
});

test('what nobody heard before an edit is told after it, as it is then', async (t) => {
  const both = await settledIn(t, 300);
  const { alice, bob } = both;
  assert.equal((await bob.coop('decide', `${FILE}#a`, 'Stays a number.')).code, 0);
  await waitFor(async () => /Stays a number/.test((await alice.coop('decisions')).stdout), { what: 'the decision' });
  await unheard(both);
  // By then bob has taken his change back: the stop that nobody heard would be untrue.
  await undo(both);
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 0, { what: 'that alice knows' });
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  const after = (await alice.hook('PostToolUse', EDIT)).stdout;
  assert.match(after, /Stays a number/);
  assert.doesNotMatch(after, /conflict|no longer merges|stop before/);
  assert.doesNotMatch((await alice.hook('PostToolUse', EDIT)).stdout, /Stays a number/);
});

test('a plan is stopped when git never answers what changed here', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, gitWith } = await start(t, undefined, 0, 0.01, { COOP_TRIAL_WAIT_MS: '3000' });
  await alice.hook('SessionStart');
  await waitFor(async () => { const { peers, graph } = await alice.who(); return peers[0]?.lights.length === 1 && graph.indexed === 1; }, { what: "bob's change and the code graph" });
  t.after(silentGit(bob, gitWith, ' status '));
  const { json } = await alice.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: `Change \`a\` in ${FILE}` } });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('a file with a filter on one branch only is taken for what it is on each, also when the branch changes while git is asked', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, gitWith, slowGit } = await start(t, undefined, 0, 0.01);
  const [held, lock] = [join(alice.clone, 'src/held.ts'), join(alice.clone, '.git/index.lock')];
  writeFileSync(join(alice.clone, '.gitattributes'), 'src/held.ts filter=mask\n');
  writeFileSync(held, 'export const one = 1;\n');
  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'held');
  await waitFor(async () => (await alice.who()).graph.indexed === 2 && (await bob.who()).peers[0]?.lights.length === 2, { what: "the code graph, and alice's files on bob's board" });
  const asked = ' --stdin filter ';
  const show = async () => {
    const { stdout, stderr } = await bob.coop('show', 'src/held.ts', '--from', 'alice');
    assert.doesNotMatch(stdout, /one/);
    return stderr;
  };
  assert.match(await show(), /a git filter .* applies to/);
  // git is still writing the files: the index is the one of the branch that is being left.
  gitWith(`: > '${lock}'; echo > '${join(alice.clone, '.gitattributes')}'`, asked);
  assert.match(await show(), /a git filter .* applies to/);
  slowGit(0);
  rmSync(lock);
  // It ends while git is asked, and the file on disk is the same: only its .gitattributes tells.
  const [attributes, once] = [join(alice.clone, '.gitattributes'), join(alice.clone, '../once')];
  gitWith(`if [ -e '${once}' ]; then echo 'src/held.ts filter=mask' > '${attributes}'; else : > '${once}'; echo > '${attributes}'; fi`, asked);
  assert.match(await show(), /a git filter .* applies to/);
  slowGit(0);
  await git(alice.clone, 'checkout', '-q', '.');
  // In a sparse checkout that one can be in the index alone.
  await git(alice.clone, 'sparse-checkout', 'set', '--no-cone', '/*', '!.gitattributes');
  const index = join(alice.clone, '.git/index');
  writeFileSync(`${index}.with`, readFileSync(index));
  await git(alice.clone, 'update-index', '--force-remove', '.gitattributes');
  writeFileSync(`${index}.without`, readFileSync(index));
  writeFileSync(index, readFileSync(`${index}.with`));
  rmSync(once);
  gitWith(`if [ -e '${once}' ]; then cp '${index}.with' '${index}'; else : > '${once}'; cp '${index}.without' '${index}'; fi`, asked);
  assert.match(await show(), /a git filter .* applies to/);
  slowGit(0);
  await git(alice.clone, 'sparse-checkout', 'disable');
  // It is done before git answers.
  const leave = `git -C '${alice.clone}' switch -qf main`;
  gitWith(leave, asked);
  assert.match(await show(), /no unmerged change/);
  slowGit(0);
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await alice.who();
  gitWith(leave, asked);
  writeFileSync(held, 'export const one = 1;\nexport const two = 2;\n');
  assert.deepEqual((await alice.who()).own.filter((light) => light.symbols), []);
});

test('the look after a commit asks for the commits beside the differences, and for filters beside the names (#503)', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, gitWith } = await start(t, undefined, 0, 0.01);
  await waitFor(async () => (await alice.who()).graph.indexed === 1, { what: 'the code graph' });
  const asked = join(alice.clone, '../asked');
  // The commits come last: the board waits for them.
  gitWith(`echo "start $*" >> '${asked}'; case " $* " in *" log "*) sleep 1.5;; *) sleep 0.3;; esac; echo "end $*" >> '${asked}'`);
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  await git(alice.clone, 'commit', '-qam', 'work');
  const [{ symbols, commit }] = (await alice.who()).own;
  assert.deepEqual([symbols, commit], [['a'], (await git(alice.clone, 'rev-parse', 'HEAD')).slice(0, 12)]);
  const lines = readFileSync(asked, 'utf8').split('\n');
  const when = (what) => lines.findIndex((line) => new RegExp(what).test(line));
  assert.ok(when('^start .* diff .*--numstat') < when('^end .* log .* -g '), lines.join('\n'));
  assert.ok(when('^start .* --stdin filter') < when(`^end .* cat-file blob .*:${FILE}`), lines.join('\n'));
});

test('a filter that comes or goes while the names of a new change are looked up is asked for again (#503)', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, gitWith, slowGit } = await start(t, undefined, 0, 0.01);
  const names = async () => (await alice.who()).own.find((light) => light.path === FILE)?.symbols;
  await waitFor(async () => (await alice.who()).graph.indexed === 1, { what: 'the code graph' });
  const [attributes, filter] = [join(alice.clone, '.gitattributes'), `${FILE} filter=mask`];
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  await git(alice.clone, 'commit', '-qam', 'work');
  await git(alice.clone, 'tag', 'work');
  for (const [before, after, then] of [[filter, '', ['a']], ['', filter, undefined]]) {
    await git(alice.clone, 'reset', '-q', '--hard', 'origin/main');
    assert.deepEqual((await alice.who()).own.filter((light) => light.path === FILE), []);
    writeFileSync(attributes, `${before}\n`);
    // At another commit the names wait for this git. What the other one says of filters is there by then.
    gitWith(`sleep 0.5; echo '${after}' > '${attributes}'`, ' ls-files --cached ');
    // The change and its commit at once: no look comes in between.
    await git(alice.clone, 'reset', '-q', '--hard', 'work');
    assert.equal(await names(), undefined, `${before} during the look`);
    slowGit(0);
    assert.deepEqual(await names(), then, `${before} after it`);
  }
});

test('when git fails to say which files have a filter, it is asked again', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, gitWith, slowGit } = await start(t, undefined, 0, 0.01);
  await waitFor(async () => (await alice.who()).graph.indexed === 1, { what: 'the code graph' });
  gitWith('exit 128', ' --stdin filter ');
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  const names = async () => (await alice.who()).own[0].symbols;
  assert.equal(await names(), undefined);
  await waitFor(async () => (await bob.who()).peers[0]?.lights.length === 1, { what: "alice's change" });
  let heard = (await bob.hook('PostToolUse', { tool: 'Edit', file: FILE })).stdout;
  slowGit(0);
  assert.deepEqual(await names(), ['a']);
  await waitFor(async () => /would not merge with alice's/.test((heard += (await bob.hook('PostToolUse', { tool: 'Bash' })).stdout)), { what: 'bob to hear of the conflict' });
  assert.doesNotMatch(heard, /git filter/);
});

test('while git writes the files, a version and new names wait, and come without a new change', async (t) => {
  const { alice, bob } = await start(t, undefined, 0);
  const lock = join(alice.clone, '.git/index.lock');
  const change = (from, to) => writeFileSync(join(alice.clone, FILE), readFileSync(join(alice.clone, FILE), 'utf8').replace(from, to));
  const names = async () => (await alice.who()).own[0]?.symbols;
  const show = () => bob.coop('show', FILE, '--from', 'alice');
  await waitFor(async () => (await alice.who()).graph.indexed === 1, { what: 'the code graph' });
  // On the board before git starts: until it is done, that stays as it was (#477).
  change('const i = 1;', 'const i = 3;');
  assert.deepEqual(await names(), ['i']);
  await waitFor(async () => (await bob.who()).peers[0]?.lights.length === 1, { what: "alice's change" });
  writeFileSync(lock, '');
  change('const a = 1;', 'const a = 3;');
  assert.deepEqual(await names(), ['i']);
  assert.match((await show()).stderr, /was being written: try again in a moment/);
  let heard = (await bob.hook('PostToolUse', { tool: 'Edit', file: FILE })).stdout;
  assert.doesNotMatch(heard, /would not merge/);
  rmSync(lock);
  await waitFor(async () => (await bob.who()).peers[0].lights[0].symbols?.join() === 'a,i', { timeoutMs: 10_000, what: 'the names' });
  await waitFor(async () => /would not merge with alice's/.test((heard += (await bob.hook('PostToolUse', { tool: 'Bash' })).stdout)), { what: 'bob to hear of the conflict' });
  // Left behind by a git that ended.
  writeFileSync(lock, '');
  utimesSync(lock, new Date(0), new Date(0));
  change('const b = 1;', 'const b = 3;');
  assert.deepEqual(await names(), ['a', 'b', 'i']);
  assert.match((await show()).stdout, /const b = 3;/);
});

test('a commit that waits for its hook holds back neither a version nor new names', async (t) => {
  const { alice, bob } = await start(t, undefined, 0);
  const [lock, hook, go] = [join(alice.clone, '.git/index.lock'), join(alice.clone, '.git/hooks/pre-commit'), join(alice.clone, '../go')];
  const names = async () => (await alice.who()).own[0]?.symbols;
  const show = () => bob.coop('show', FILE, '--from', 'alice').then(({ stdout, stderr }) => stdout + stderr);
  await waitFor(async () => (await alice.who()).graph.indexed === 1, { what: 'the code graph' });
  mkdirSync(join(hook, '..'), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nwhile [ ! -e ../go ]; do sleep 0.05; done\n');
  chmodSync(hook, 0o755);
  const changed = TEXT.replace('const a = 1;', 'const a = 3;');
  writeFileSync(join(alice.clone, FILE), changed);
  const committed = git(alice.clone, 'commit', '-qam', 'work');
  await waitFor(() => statSync(lock, { throwIfNoEntry: false })?.size, { what: 'the hook of the commit' });
  try {
    assert.deepEqual(await names(), ['a']);
    assert.match(await show(), /const a = 3;/);
    // Changed under the lock, as by a hook that formats the files.
    writeFileSync(join(alice.clone, FILE), changed.replace('const b = 1;', 'const b = 3;'));
    assert.deepEqual(await names(), ['a', 'b']);
    assert.match(await show(), /const b = 3;/);
    // The hook runs a git that writes the files.
    writeFileSync(`${lock}.lock`, '');
    assert.match(await show(), /was being written: try again in a moment/);
    rmSync(`${lock}.lock`);
    assert.match(await show(), /const b = 3;/);
  } finally {
    writeFileSync(go, '');
    await committed;
  }
});

test('names come with the look during which git wrote the index; where the rules changed, or the file went, they wait for the next', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, gitWith, slowGit } = await start(t, undefined, 0, 0.01);
  const [asked, added] = [' --stdin filter ', join(alice.clone, 'src/new.ts')];
  const names = async (path = FILE) => (await alice.who()).own.find((light) => light.path === path)?.symbols;
  await waitFor(async () => (await alice.who()).graph.indexed === 1, { what: 'the code graph' });
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const a = 1;', 'const a = 3;'));
  gitWith(`git -C '${alice.clone}' add -A`, asked);
  assert.deepEqual(await names(), ['a']);
  writeFileSync(added, 'export const one = 1;\n');
  gitWith(`rm -f '${added}'`, asked);
  assert.equal(await names('src/new.ts'), undefined);
  writeFileSync(join(alice.clone, FILE), TEXT.replace('const b = 1;', 'const b = 3;'));
  gitWith(`echo >> '${join(alice.clone, '.gitattributes')}'`, asked);
  assert.equal(await names(), undefined);
  slowGit(0);
  // Before the look that comes every 20 seconds.
  await waitFor(async () => (await bob.who()).peers[0]?.lights.find((light) => light.path === FILE)?.symbols?.join() === 'b', { timeoutMs: 10_000, what: 'the names' });
});

test('a version saved while it is asked for is read again', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, bob, gitWith } = await start(t, undefined, 0, 0.01);
  const [file, saved] = [join(alice.clone, FILE), join(alice.clone, '../saved')];
  writeFileSync(file, TEXT.replace('const a = 1;', 'const a = 3;'));
  await waitFor(async () => (await alice.who()).own.length === 1 && (await bob.who()).peers[0]?.lights.length === 1, { what: "alice's change" });
  gitWith(`[ -e '${saved}' ] || { : > '${saved}'; echo '// saved' >> '${file}'; }`, ' ls-files -v ');
  assert.match((await bob.coop('show', FILE, '--from', 'alice')).stdout, /const a = 3;[^]*\/\/ saved/);
});
