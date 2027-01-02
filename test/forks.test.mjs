// People who work from forks on the project's board (#141), end to end without Claude: a project, forks of it
// listed and not, and a checkout of the project itself, on one relay.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { CLONE, SERVER, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/list.ts';
const body = (name, text) => `export function ${name}() {\n  return '${text}';\n}\n`;
const START = body('first', 'one') + '\n' + body('middle', 'two') + '\n' + body('last', 'three');

let world;
let relay;
let project;
let invite;
const devs = {};
const invites = {};

const address = (name) => join(world.dir, `${name}.git`);
const line = async (d, name) => new RegExp(`^${name}: +(.*)$`, 'm').exec((await d.coop('status')).stdout)?.[1] ?? '';
const connected = (d) => waitFor(async () => (await line(d, 'relay')).startsWith('connected'), { what: `${d.name} to connect` });
const names = async (d) => (await d.who()).peers.map((peer) => peer.user).sort();

/** A fork of the project as it is now, and its owner's checkout of it. */
async function fork(name, { upstream = true } = {}) {
  await git(world.dir, 'clone', '--quiet', '--bare', project, address(name));
  const clone = join(world.dir, name);
  await git(world.dir, ...CLONE, '-c', `user.name=${name}`, '-c', `user.email=${name}@example.invalid`, address(name), clone);
  if (upstream) {
    await git(clone, 'remote', 'add', 'upstream', project);
    await git(clone, 'fetch', '--quiet', 'upstream');
  }
  await git(clone, 'checkout', '--quiet', '-b', `feat/${name}`);
  return clone;
}

/** A commit on the project's main, as a merged pull request makes it. */
async function land(change) {
  const seed = join(world.dir, 'seed');
  await git(seed, 'pull', '--quiet', '--ff-only');
  await change(seed);
  await git(seed, 'add', '-A');
  await git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'commit', '--quiet', '-m', 'landed');
  await git(seed, 'push', '--quiet', 'origin', 'HEAD:main');
}

before(async () => {
  world = await makeWorld({ [FILE]: START, 'other.txt': 'x\n' }, ['pat']);
  project = address('origin');
  const db = join(world.dir, 'relay.db');
  invite = async (name, repo, to = relay.url) => {
    const made = await run(process.execPath, [SERVER, 'invite', name, '--repo', repo, '--address', to, '--db', db]);
    assert.equal(made.code, 0, made.stderr);
    return made.stdout.trim();
  };
  await invite('nobody', project, 'ws://127.0.0.1:1');
  relay = await startRelay(world.dir, '');
  for (const name of ['pat', 'maya', 'zoe', 'priv', 'late', 'solo']) invites[name] = await invite(name, project, relay.url);
  invites.elsewhere = await invite('elsewhere', 'github.com/acme/other', relay.url);
  for (const name of ['maya', 'zoe', 'priv']) devs[name] = developer(name, await fork(name), relay, invites[name], { COOP_SHARE_CODE: 'true' });
  devs.pat = developer('pat', world.clones.pat, relay, invites.pat, { COOP_SHARE_CODE: 'true' });
});

after(async () => {
  for (const d of Object.values(devs)) await d.stop().catch(() => {});
  await relay?.stop();
  world?.cleanup();
});

test('an upstream alone moves nobody: the fork stays on its own board, and status says how to share', async () => {
  const { maya } = devs;
  await maya.hook('SessionStart');
  await waitFor(async () => /your invite does not open this repository \(see the fork: line below\)$/.test(await line(maya, 'relay')), { what: "the refusal of the fork's own board" });
  assert.equal(await line(maya, 'board'), join(world.dir, 'maya'));
  const said = await line(maya, 'fork');
  assert.ok(said.includes(`"board": "${join(world.dir, 'origin')}" and "forks": ["${join(world.dir, 'maya')}"]`), said);

  // Written here, it is not the project's word yet.
  writeFileSync(join(maya.clone, '.coop.json'), JSON.stringify({ board: project, forks: [address('maya')] }));
  await maya.hook('SessionStart', { session: 'own-file' });
  assert.equal(await line(maya, 'board'), join(world.dir, 'maya'));
  await git(maya.clone, 'clean', '-fdq');
});

test('once the project lists them, forks and the project itself share a board; a fork it does not list stays out', async () => {
  const { maya, zoe, priv, pat } = devs;
  await land((seed) => writeFileSync(join(seed, '.coop.json'), JSON.stringify({ board: project, forks: [address('maya'), address('zoe'), address('late')] })));
  for (const d of [maya, zoe, priv]) await git(d.clone, 'fetch', '--quiet', 'upstream');
  // The private copy even has the file, as anyone who merges from the project does.
  await git(priv.clone, 'merge', '--quiet', 'upstream/main');
  assert.match(await line(maya, 'fork'), /start a new session to be on its board/);
  await Promise.all([maya, zoe, priv, pat].map((d) => d.hook('SessionStart', { session: 'listed' })));
  await Promise.all([maya, zoe, pat].map(connected));
  for (const d of [maya, zoe, pat]) assert.equal(await line(d, 'board'), join(world.dir, 'origin'));
  assert.match(await line(zoe, 'fork'), /it is on that board and not on its own, and main is upstream's$/);
  await waitFor(async () => (await names(pat)).join() === 'maya,zoe', { what: 'pat to see both forks' });
  assert.equal(await line(pat, 'fork'), '', 'nothing to say of the project itself');

  assert.equal(await line(priv, 'board'), join(world.dir, 'priv'));
  assert.match(await line(priv, 'relay'), /^NOT connected .*does not open this repository/);
  writeFileSync(join(priv.clone, 'secret-plan.txt'), 'x\n');
  await priv.who();
  assert.deepEqual(await names(pat), ['maya', 'zoe']);
});

test('a listed fork without the project as a remote is told what to add', async () => {
  const late = (devs.late = developer('late', await fork('late', { upstream: false }), relay, invites.late));
  await late.hook('SessionStart');
  assert.equal(await line(late, 'board'), join(world.dir, 'late'));
  assert.match(await line(late, 'fork'), /git remote add upstream <the project's address>, git fetch upstream/);
  await waitFor(async () => /your invite does not open this repository \(see the fork: line below\)$/.test(await line(late, 'relay')), { what: 'the refusal' });
  assert.match((await late.coop('who')).stdout, /does not open this repository \(see the fork: line of coop status\)\n/);
  await git(late.clone, 'remote', 'add', 'upstream', project);
  await git(late.clone, 'fetch', '--quiet', 'upstream');
  await late.hook('SessionStart', { session: 'again' });
  await connected(late);
  assert.equal(await line(late, 'board'), join(world.dir, 'origin'));
  // On the project's board with an invite made for something else: that access has to be opened to it.
  const wrong = developer('late', late.clone, relay, invites.elsewhere);
  await wrong.hook('SessionStart', { session: 'elsewhere' });
  await waitFor(async () => /does not open this repository \(retrying; if this repository is your team's, ask whoever runs the relay to run `node ~\/\.coop\/coop-server\.cjs allow <the name you were invited under> --repo (\S+origin|<what the board: line says>)` there/.test(await line(wrong, 'relay')), { what: 'the refusal on the board' });
  await late.stop();
});

test('an own fork that the project does not list and that has no upstream gets to the board by what status says, one sentence after the other (#1050)', async () => {
  const solo = (devs.solo = developer('solo', await fork('solo', { upstream: false }), relay, invites.solo));
  // Forked before the project had a list: with one here, the fork: line says it all at once.
  rmSync(join(solo.clone, '.coop.json'));
  await solo.hook('SessionStart');
  await waitFor(async () => /does not open this repository \(retrying; if this is your own fork of your team's repository, run/.test(await line(solo, 'relay')), { what: 'the refusal' });
  const [add, fetch] = [...(await line(solo, 'relay')).matchAll(/`git ([^`]+)`/g)].map(([, command]) => command);
  await git(solo.clone, ...add.replace('<the address of that repository>', project).split(' '));
  await git(solo.clone, ...fetch.split(' '));
  const entry = /must have "board": "(.+?)" and "forks": \["(.+?)"\]; then git fetch upstream and start a new session$/.exec(await line(solo, 'fork'));
  await land((seed) => {
    const file = join(seed, '.coop.json');
    const { forks } = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ board: entry[1], forks: [...forks, entry[2]] }));
  });
  await git(solo.clone, 'fetch', '--quiet', 'upstream');
  await solo.hook('SessionStart', { session: 'again' });
  await connected(solo);
  assert.equal(await line(solo, 'board'), join(world.dir, 'origin'));
  await solo.stop();
});

test('an origin set during a session: status says to start a new one, not to open the board of the first commit (#1050)', async () => {
  const clone = join(world.dir, 'later');
  await git(world.dir, ...CLONE, project, clone);
  await git(clone, 'remote', 'remove', 'origin');
  const later = (devs.later = developer('pat', clone, relay, invites.pat));
  await later.hook('SessionStart');
  await waitFor(async () => /\(retrying; if this repository is your team's, .* --repo ['"]?root:/.test(await line(later, 'relay')), { what: 'the refusal without an origin' });
  assert.match(await line(later, 'board'), /^first commit [0-9a-f]{12} \(this repository has no origin\)$/);
  await git(clone, 'remote', 'add', 'origin', project);
  assert.match(await line(later, 'relay'), /does not open this repository \(its origin was set or changed since co-op started here: start a new Claude Code session\)$/);
  const board = await line(later, 'board');
  assert.ok(board.endsWith(`start a new session to be on the board of ${join(world.dir, 'origin')})`), board);
  await later.hook('SessionStart', { session: 'again' });
  await connected(later);
  assert.equal(await line(later, 'board'), join(world.dir, 'origin'));
  await later.stop();
});

test('a listed fork is told to fetch, or to name a main that is called something else; a trunk main is found by fetch alone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-fork-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A new process each time, as `coop status` is: the checkout's project is asked once per process.
  const ask = async (cwd) => {
    const module = new URL('../packages/daemon/src/git.ts', import.meta.url).href;
    const script = `const { forkNote, repoKey } = await import(${JSON.stringify(module)});\nconst key = await repoKey(process.cwd());\nconsole.log(JSON.stringify({ board: key, fork: await forkNote(process.cwd(), key) }));`;
    const result = await run(process.execPath, ['--input-type=module', '-e', script], { cwd });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  for (const main of ['main', 'next', 'trunk']) {
    // The project lists the fork on its main branch.
    const project = join(dir, main, 'project');
    await git(dir, 'init', '-q', '-b', main, project);
    writeFileSync(join(project, '.coop.json'), JSON.stringify({ board: 'github.com/acme/widgets', forks: ['github.com/maya/widgets'] }));
    await git(project, 'add', '-A');
    await git(project, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'list the fork');

    // The fork's checkout, with the project as upstream and not fetched yet: the file it has moves no board.
    const fork = join(dir, main, 'fork');
    await git(dir, 'clone', '-q', project, fork);
    await git(fork, 'remote', 'set-url', 'origin', 'https://github.com/maya/widgets.git');
    await git(fork, 'remote', 'add', 'upstream', 'https://github.com/acme/widgets.git');
    const before = await ask(fork);
    assert.equal(before.board, 'github.com/maya/widgets', main);
    assert.match(before.fork, /but its main is not here\. To be on the project's board: git fetch upstream and start a new session$/, main);

    // What `git fetch upstream` leaves with a git older than 2.48: the branch, without upstream/HEAD.
    await git(fork, 'fetch', '-q', project, `+refs/heads/${main}:refs/remotes/upstream/${main}`);
    const after = await ask(fork);
    if (main === 'next') {
      assert.equal(after.board, 'github.com/maya/widgets');
      assert.match(after.fork, /main branch has another name\. To be on the project's board: git remote set-head upstream -a and start a new session$/, main);
    } else {
      assert.equal(after.board, 'github.com/acme/widgets', main);
      assert.match(after.fork, /it is on that board and not on its own, and main is upstream's$/, main);
    }
  }

  // The project's main is here and does not list the fork: the file is only in this checkout, and no other name of main would help.
  const project = join(dir, 'unlisted', 'project');
  await git(dir, 'init', '-q', '-b', 'main', project);
  await git(project, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'one');
  const fork = join(dir, 'unlisted', 'fork');
  await git(dir, 'clone', '-q', project, fork);
  writeFileSync(join(fork, '.coop.json'), JSON.stringify({ board: 'github.com/acme/widgets', forks: ['github.com/maya/widgets'] }));
  await git(fork, 'remote', 'set-url', 'origin', 'https://github.com/maya/widgets.git');
  await git(fork, 'remote', 'add', 'upstream', 'https://github.com/acme/widgets.git');
  await git(fork, 'fetch', '-q', project, '+refs/heads/main:refs/remotes/upstream/main');
  assert.match((await ask(fork)).fork, /^on its own board, not on that of github\.com\/acme\/widgets /);
});

test('a contributor whose fork lists the project as its own fork moves nobody who adds it as a remote', async () => {
  const { pat } = devs;
  const visitor = await fork('visitor');
  writeFileSync(join(visitor, '.coop.json'), JSON.stringify({ board: address('visitor'), forks: [project] }));
  await git(visitor, 'add', '-A');
  await git(visitor, 'commit', '--quiet', '-m', 'mine');
  await git(visitor, 'push', '--quiet', 'origin', 'HEAD:main');
  await git(pat.clone, 'remote', 'add', 'visitor', address('visitor'));
  await git(pat.clone, 'fetch', '--quiet', 'visitor');
  await pat.hook('SessionStart', { session: 'visited' });
  await connected(pat);
  assert.equal(await line(pat, 'board'), join(world.dir, 'origin'));
  assert.equal(await line(pat, 'fork'), '');
});

test('stop, adopt, landing on the project and restack between two forks, one of them on a main the other has not fetched', async () => {
  const { maya, zoe } = devs;
  await land((seed) => writeFileSync(join(seed, 'other.txt'), 'y\n'));
  await git(maya.clone, 'fetch', '--quiet', 'upstream');
  await git(maya.clone, 'merge', '--quiet', '--ff-only', 'upstream/main');
  const theirs = START.replace("return 'two'", "return ['two', 'more']");
  writeFileSync(join(maya.clone, FILE), theirs);
  // What came from the project's main is nobody's change, though maya's fork does not have it on its own main.
  assert.deepEqual((await maya.who()).own.map((light) => light.path), [FILE]);
  await waitFor(async () => (await zoe.who()).peers.some((peer) => peer.user === 'maya' && peer.lights.some((light) => light.path === FILE)), { what: "zoe to see maya's change" });

  const stopped = await zoe.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: "return 'two'", new_string: "return 'zwei'" } });
  assert.equal(stopped.json?.hookSpecificOutput?.permissionDecision, 'deny', stopped.stdout);
  assert.match(stopped.stdout, /maya/);

  const early = await zoe.coop('adopt', FILE);
  assert.notEqual(early.code, 0);
  assert.match(early.stderr, /git fetch upstream and try again/);
  await git(zoe.clone, 'fetch', '--quiet', 'upstream');
  const taken = await zoe.coop('adopt', FILE);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stdout, /Once it is on main: commit, git fetch upstream, coop restack\./);
  writeFileSync(join(zoe.clone, FILE), theirs.replace("'more'", "'more', 'zoe'"));
  await git(zoe.clone, 'commit', '--quiet', '-am', 'on top of maya');

  const waiting = await zoe.coop('restack');
  assert.notEqual(waiting.code, 0);
  assert.match(waiting.stderr, /upstream\/main/);
  assert.match(waiting.stderr, /git fetch upstream/);

  // Squashed into the project, while main moved in the same file.
  await land((seed) => writeFileSync(join(seed, FILE), theirs.replace("'one'", "'uno'")));
  await git(zoe.clone, 'fetch', '--quiet', 'upstream');
  const done = await zoe.coop('restack');
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /merged upstream\/main into your branch/);
  assert.equal(await git(zoe.clone, 'show', `HEAD:${FILE}`), theirs.replace("'one'", "'uno'").replace("'more'", "'more', 'zoe'"));
  await git(zoe.clone, 'merge-base', '--is-ancestor', 'upstream/main', 'HEAD');
  assert.deepEqual((await zoe.who()).own.map((light) => light.path), [FILE]);
});

test("the project's list of forks counts with a byte order mark, as some programs on Windows write it (#724)", async () => {
  const { maya } = devs;
  await land((seed) => writeFileSync(join(seed, '.coop.json'), `\uFEFF${JSON.stringify({ board: project, forks: [address('maya')] })}`));
  await git(maya.clone, 'fetch', '--quiet', 'upstream');
  assert.match(await line(maya, 'fork'), /it is on that board and not on its own, and main is upstream's$/);
});

test('who is connected to the board of their own fork and alone there is told so once a session, and why; with somebody else there nothing is said', async () => {
  const start = async (name, options, clone) => {
    const d = (devs[name] = developer(name, clone ?? (await fork(name, options)), relay, await invite(name, address('own'))));
    await d.hook('SessionStart');
    return d;
  };
  const told = async (d, session) => (await d.hook('UserPromptSubmit', { session, prompt: 'x' })).json?.systemMessage ?? '';
  // Without the project as a remote, and without a file that says there is one, only who asks gets to know.
  const own = await start('own', { upstream: false });
  await connected(own);
  const file = join(own.clone, '.coop.json');
  const list = readFileSync(file);
  rmSync(file);
  assert.equal(await told(own, 'one'), '');
  assert.match(await line(own, 'fork'), /^nobody else is on this board now; if this is your own fork of your team's repository, run `git remote add upstream /);
  writeFileSync(file, list);
  assert.match(await told(own, 'one'), /: the \.coop\.json here lists the forks of a project, and not this one\. To be on the project's board: have "\S*own" added to "forks"/);
  await git(own.clone, 'remote', 'add', 'upstream', project);
  await git(own.clone, 'fetch', '--quiet', 'upstream');
  assert.equal(await told(own, 'one'), '');
  assert.match(await told(own, 'two'), /^co-op is connected, and nobody else is on this checkout's board\. The fork: line of coop status says: on its own board, not on that of \S*origin \(remote upstream\)[^]* `claude plugin disable coop@coop --scope local`/);

  const clone = join(world.dir, 'second');
  await git(world.dir, ...CLONE, address('own'), clone);
  await connected(await start('second', {}, clone));
  await waitFor(async () => (await names(own)).join() === 'second', { what: 'the second person on the board' });
  assert.equal(await told(own, 'four'), '');
});
