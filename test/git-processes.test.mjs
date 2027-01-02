// What a look at the working tree costs in git processes (#149), and that asking git less
// does not make the board older than the files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { baseCommit, cameFrom, changedFiles, commitWithFiles, commonBase, fileAt, fileHunks, fileSteps, findGit, gitResult, hasFilter, headMark, inTurn, isClean, isIgnored, isUnmerged, MAX_GIT_AT_ONCE, readTogether, repoKey, roomFor, treeDiff, treeStatus, untrackedFiles } from '../packages/daemon/src/git.ts';
import { CLONE, developer, git, makeWorld, removeTree, run, startRelay, waitFor } from './helpers.mjs';
import { FILES, LIST, setup, TWO } from './three.mjs';

const FILE = 'src/a.ts';
const START = 'export function one() {\n  return 1\n}\nexport function two() {\n  return 2\n}\n';

test('a scan starts two git processes when nothing changed, four when something did, and never misses a change', async (t) => {
  const world = await makeWorld({ [FILE]: START, 'src/b c.ts': START, 'src/held.ts': START, '.gitattributes': 'src/held.ts filter=mask\n' }, ['alice']);
  const relay = await startRelay(world.dir, 'git-token');
  const trace = join(world.dir, 'trace');
  const alice = developer('alice', world.clones.alice, relay, 'git-token', { GIT_TRACE2: trace });
  t.after(async () => {
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  const started = () => (existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter((line) => / version /.test(line)).length : 0);
  /** What this checkout's board says after a scan of its own, and how many git processes that took. */
  const scan = async () => {
    const before = started();
    const { own, branch } = await alice.who();
    return { own, branch, processes: started() - before };
  };
  const names = ({ own }, path = FILE) => own.find((light) => light.path === path)?.symbols;

  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).graph.indexed === 3, { what: 'the code graph' });
  // Its names are held back, and that is asked once (#479).
  writeFileSync(join(alice.clone, 'src/held.ts'), START.replace('return 1', 'return 5'));
  // The daemon also scans by itself, now and then in the same moment: the fewest of three is what one scan takes.
  const after = [];
  const quiet = [];
  for (const value of [5, 6, 7]) {
    writeFileSync(join(alice.clone, FILE), START.replace('return 1', `return ${value}`));
    for (const counts of [after, quiet]) {
      const seen = await scan();
      assert.deepEqual(names(seen), ['one']);
      counts.push(seen.processes);
    }
  }
  assert.ok(Math.min(...after) <= 4, `${after} git processes after a change`);
  assert.ok(Math.min(...quiet) <= 2, `${quiet} git processes with nothing changed`);
  assert.equal(names(await scan(), 'src/held.ts'), undefined);
  await git(alice.clone, 'checkout', '-q', 'src/held.ts');

  // The same size, and git status prints the same line for it.
  writeFileSync(join(alice.clone, FILE), START.replace('return 2', 'return 5'));
  assert.deepEqual(names(await scan()), ['two']);
  // The same change, committed: still a change against main. Then undone.
  await git(alice.clone, 'commit', '-qam', 'two');
  assert.deepEqual(names(await scan()), ['two']);
  writeFileSync(join(alice.clone, FILE), START);
  assert.deepEqual((await scan()).own, []);
  // A new file, one with a space in its name, one deleted.
  writeFileSync(join(alice.clone, 'src/new.ts'), 'export const fresh = 1\n');
  writeFileSync(join(alice.clone, 'src/b c.ts'), START.replace('return 1', 'return 5'));
  const several = await scan();
  assert.deepEqual([names(several, 'src/new.ts'), names(several, 'src/b c.ts')], [['fresh'], ['one']]);
  // Files that a sparse checkout hides are asked for once.
  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'several');
  await git(alice.clone, 'sparse-checkout', 'set', '--no-cone', '/README.md');
  const away = [await scan(), await scan(), await scan(), await scan()].map((seen) => seen.processes);
  assert.ok(Math.min(...away) <= 2, `${away} git processes with files hidden`);
  await git(alice.clone, 'sparse-checkout', 'disable');
  await git(alice.clone, 'checkout', '-q', '--detach');
  assert.match((await scan()).branch, /^detached@[0-9a-f]{4,}$/);
  // Each commit has the code graph look at the whole list of files: which are new the scan has just asked (#1081).
  writeFileSync(join(alice.clone, 'src/newer.ts'), 'export const fresher = 1\n');
  const before = readFileSync(trace, 'utf8').length;
  await git(alice.clone, 'commit', '-q', '--allow-empty', '-m', 'another');
  await waitFor(async () => (await alice.who()).graph.indexed === 5, { what: 'the new file in the code graph' });
  const lists = readFileSync(trace, 'utf8').slice(before).match(/ start .*ls-files --.*/g).map((line) => line.slice(line.indexOf('ls-files')));
  assert.deepEqual([...new Set(lists)], ['ls-files --cached -z']);

  if (process.platform !== 'darwin') return;
  // git takes one thread for the look that comes every 20 seconds, and not where somebody waits.
  const looks = () => readFileSync(trace, 'utf8').match(/ start .* status .*/g).map((line) => line.includes('core.preloadIndex=false'));
  await waitFor(() => looks().includes(true), { timeoutMs: 30_000, what: 'a look by itself' });
  assert.ok(looks().filter((calm) => !calm).length > looks().filter(Boolean).length, `${looks()}`);
});

test('the differences of a branch that is checked out during a scan are not kept for the one that was left', { skip: process.platform === 'win32' && 'its git stands in as a shell script' }, async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice']);
  const relay = await startRelay(world.dir, 'git-token');
  const [bin, before, after] = ['bin', 'before', 'after'].map((name) => join(world.dir, name));
  const alice = developer('alice', world.clones.alice, relay, 'git-token', { PATH: `${bin}${delimiter}${process.env.PATH}` });
  t.after(async () => {
    for (const file of [before, after]) rmSync(file, { force: true });
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  // A git that waits before it looks for differences, and again after it, for as long as those files are there.
  const real = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  const wait = (file) => `if [ -e '${file}' ]; then : > '${file}.on'; while [ -e '${file}' ]; do sleep 0.05; done; fi`;
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" diff "*) ${wait(before)}; '${real}' "$@"; code=$?; ${wait(after)}; exit $code;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const board = async () => (await alice.who()).own.map((light) => light.path);
  await alice.hook('SessionStart');
  const [file, lock] = [join(alice.clone, FILE), join(alice.clone, '.git/index.lock')];
  const during = async (text, leave, comeBack) => {
    writeFileSync(file, text);
    assert.deepEqual(await board(), [FILE]);
    await git(alice.clone, 'commit', '-qam', 'work');
    for (const hold of [before, after]) {
      rmSync(`${hold}.on`, { force: true });
      writeFileSync(hold, '');
    }
    const scan = board();
    await waitFor(() => existsSync(`${before}.on`), { what: 'a scan to ask for the differences' });
    await leave();
    rmSync(before);
    await waitFor(() => existsSync(`${after}.on`), { what: 'the differences' });
    await comeBack(() => (rmSync(after), scan));
    assert.deepEqual(await board(), [FILE]);
  };
  await during(START.replace('return 1', 'return 5'), () => git(alice.clone, 'checkout', '-q', '-b', 'feat/next', 'origin/main'), async (end) => {
    await git(alice.clone, 'checkout', '-q', 'feat/alice');
    await end();
  });
  // A checkout that has written the file and is not done when the scan ends.
  const text = START.replace('return 1', 'return 6');
  await during(text, () => [lock, file].forEach((path) => writeFileSync(path, path === file ? START : '')), async (end) => {
    await end();
    writeFileSync(file, text);
    rmSync(lock);
  });
});

test('an edit of a file that has nothing to do with one a teammate moved starts no merge, once there is one (#325)', async (t) => {
  const world = await makeWorld({ [FILE]: START, 'src/moved.ts': START.replaceAll('return', 'return 1 +'), 'src/user.ts': START }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'git-token');
  const trace = join(world.dir, 'trace');
  const alice = developer('alice', world.clones.alice, relay, 'git-token', { GIT_TRACE2: trace, COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '20000' });
  const bob = developer('bob', world.clones.bob, relay, 'git-token', { COOP_SHARE_CODE: 'true' });
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  await Promise.all([alice.hook('SessionStart'), bob.hook('SessionStart')]);
  await waitFor(async () => (await alice.who()).graph.indexed === 3, { what: 'the code graph' });
  // She changes the file that he moves, and one that imports it.
  writeFileSync(join(alice.clone, 'src/moved.ts'), START.replaceAll('return', 'return 1 +').replace('one', 'first'));
  writeFileSync(join(alice.clone, 'src/user.ts'), `import { two } from './moved';\n${START}`);
  await alice.hook('PostToolUse', { tool: 'Bash' });
  mkdirSync(join(bob.clone, 'src/new'));
  renameSync(join(bob.clone, 'src/moved.ts'), join(bob.clone, 'src/new/moved.ts'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.length === 2), { what: 'what he moved' });

  const merges = () => (existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter((line) => / start .*fast-import/.test(line)).length : 0);
  const edit = (to) => alice.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: 'return 1', new_string: `return ${to}` } });
  assert.match((await edit(5)).stdout, /src\/user\.ts uses src\/moved\.ts, which bob's unmerged version no longer has/);
  const before = merges();
  assert.ok(before > 0);
  for (const to of [6, 7]) await edit(to);
  assert.equal(merges(), before);
});

test('an edit of a file that a teammate moved starts seven git processes after its Read, and he is asked nothing of git that a deleted file has not (#327)', async (t) => {
  const names = ['a', 'b', 'c', 'd'].map((name) => `src/${name}.ts`);
  const world = await makeWorld(Object.fromEntries(names.map((name) => [name, `// ${name}\n${START}`])), ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'git-token');
  const people = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'git-token', { GIT_TRACE2: join(world.dir, `trace-${name}`), COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '20000' }));
  const [alice, bob] = people;
  t.after(async () => {
    await Promise.allSettled(people.map((dev) => dev.stop()));
    await relay.stop();
    world.cleanup();
  });
  const started = ({ name }) => readFileSync(join(world.dir, `trace-${name}`), 'utf8').split('\n').filter((line) => / start /.test(line));
  await Promise.all(people.map((dev) => dev.hook('SessionStart')));
  mkdirSync(join(bob.clone, 'src/new'));
  for (const name of names) renameSync(join(bob.clone, name), join(bob.clone, name.replace('src/', 'src/new/')));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.length === 8), { what: 'what he moved' });
  await alice.hook('PreToolUse', { tool: 'Read', file: FILE });
  await waitFor(() => started(alice).some((line) => line.includes('cat-file')), { what: 'the merge that the Read asks for' });
  // A scan of its own may come in the same moment: the fewest of four is what an edit takes.
  const counts = [];
  for (const to of [5, 6, 7, 8]) {
    const before = started(alice).length;
    const { stdout } = await alice.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: 'return 1', new_string: `return ${to}` } });
    assert.doesNotMatch(stdout, /"deny"/);
    counts.push(started(alice).length - before);
  }
  assert.ok(Math.min(...counts) <= 7, `${counts} git processes for an edit`);
  const ignored = started(bob).filter((line) => line.includes('check-ignore'));
  assert.ok(ignored.length <= 4, `${ignored.length} for four new files and four deleted`);
});

test('neither a link to a folder nor a checkout in a folder is a new file of this one (#465)', async (t) => {
  const world = await makeWorld({ [FILE]: START, '.gitignore': 'node_modules/\n' }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  await git(alice, 'worktree', 'add', '-q', '-b', 'other', join(alice, '.claude/worktrees/other'));
  symlinkSync(world.dir, join(alice, 'node_modules'), 'junction');
  writeFileSync(join(alice, 'new.ts'), 'x\n');
  assert.deepEqual([(await treeStatus(alice)).untracked, await untrackedFiles(alice)], [['new.ts'], ['new.ts']]);
});

test('git is asked once which files it ignores for all who ask at once, and says of each what it says of it alone (#353)', async (t) => {
  const world = await makeWorld({ [FILE]: START, '.gitignore': '*.log\n!kept.log\n/build/\n' }, ['alice']);
  const { alice } = world.clones;
  const trace = join(world.dir, 'trace');
  t.after(() => {
    delete process.env.GIT_TRACE2;
    world.cleanup();
  });
  await git(world.dir, ...CLONE, join(world.dir, 'origin.git'), join(alice, 'vendor'));
  writeFileSync(join(alice, 'src/tracked.log'), 'x\n');
  await git(alice, 'add', '-f', 'src/tracked.log', 'vendor');
  if (process.platform !== 'win32') symlinkSync(world.dir, join(alice, 'linked'));
  const good = [FILE, 'src/a.log', 'kept.log', 'src/tracked.log', 'build/a.ts', '!src/a.log', '"q".log', 'a b.log', 'é.log', 'new\nline.log', 'src/a.log\n', ':odd.log', ':/top.log', 'e\u0301.log', '\ud800.log'];
  // In a submodule, outside the repository, a name that git reads as something else, none, behind a link.
  const bad = ['vendor/src/a.log', '../outside.log', ':!a.log', ':(odd)a.log', '', ...(process.platform === 'win32' ? [] : ['linked/a.log'])];
  const expected = [];
  for (const path of [...good, ...bad]) expected.push({ 0: true, 1: false }[(await gitResult(alice, ['check-ignore', '-q', '--', path])).code] ?? null);
  assert.deepEqual(expected.slice(0, 5), [false, true, false, false, true]);
  const answers = expected.slice(0, good.length);
  assert.ok(!answers.includes(null));
  assert.deepEqual(expected.slice(good.length), bad.map(() => null));

  const ask = (paths) => Promise.all(paths.map((path) => isIgnored(alice, path)));
  process.env.GIT_TRACE2 = trace;
  assert.deepEqual(await ask(good), answers);
  // The last two do not come back from git as they are sent: each is asked for alone.
  assert.equal(readFileSync(trace, 'utf8').split('\n').filter((line) => / start .*check-ignore/.test(line)).length, 3);
  for (const path of bad) assert.deepEqual(await ask([...good, path, ...good]), [...answers, null, ...answers], `beside ${JSON.stringify(path)}`);
});

for (const [what, command, ask, name, rule] of [
  ['is ignored', 'check-ignore', isIgnored, '.gitignore', (paths) => `${paths}\n`],
  ['has a filter', 'check-attr', hasFilter, '.gitattributes', (paths) => `${paths} filter=mask\n`],
]) test(`whether a file ${what} is told by a git that started after the question, and by none that was ended (#353)`, { skip: process.platform === 'win32' && 'its git stands in as a shell script' }, async (t) => {
  const world = await makeWorld({ 'src/b.ts': START, [name]: rule('*.log') }, ['alice']);
  const { alice } = world.clones;
  const [bin, log, hold, end] = ['bin', 'log', 'hold', 'end'].map((name) => join(world.dir, name));
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
    rmSync(hold, { force: true });
    world.cleanup();
  });
  // A git that has its answer and keeps it while `hold` is there, or is killed while `end` is.
  const real = (await run('sh', ['-c', 'command -v git'])).stdout.trim();
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n'${real}' "$@"; code=$?\ncase " $* " in *${command}*) echo asked >> '${log}'; [ -e '${end}' ] && kill -9 $$; while [ -e '${hold}' ]; do sleep 0.05; done;; esac\nexit $code\n`, { mode: 0o755 });
  const asked = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0);
  process.env.PATH = `${bin}${delimiter}${before}`;
  writeFileSync(hold, '');
  const first = ask(alice, FILE);
  await waitFor(() => asked() === 1, { what: 'git to have an answer' });
  writeFileSync(join(alice, name), rule('*.ts'));
  const later = Promise.all(['src/b.ts', FILE, 'src/a.log'].map((path) => ask(alice, path)));
  rmSync(hold);
  assert.equal(await first, false);
  // As git says of each now: one in its index is not ignored.
  assert.deepEqual(await later, [ask === hasFilter, true, false]);
  assert.equal(asked(), 2);
  writeFileSync(end, '');
  assert.deepEqual(await Promise.all([FILE, 'src/b.ts'].map((path) => ask(alice, path))), [null, null]);
  assert.equal(asked(), 3, 'none is asked for again');
  rmSync(end);
  assert.equal(await ask(alice, FILE), true);
});

test("a remote's address that git failed to spell out is asked for again", { skip: process.platform === 'win32' && 'its git stands in as a shell script' }, async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice']);
  const { alice } = world.clones;
  const [bin, end] = ['bin', 'end'].map((name) => join(world.dir, name));
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
    world.cleanup();
  });
  await git(alice, 'config', 'url.https://github.com/.insteadOf', 'short/');
  await git(alice, 'remote', 'set-url', 'origin', 'short/acme/shop');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ls-remote "*) [ -e '${end}' ] && exit 1;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${before}`;
  writeFileSync(end, '');
  assert.equal(await repoKey(alice), 'short/acme/shop');
  rmSync(end);
  assert.equal(await repoKey(alice), 'github.com/acme/shop');
});

test('a teammate who asks for many files is answered by one git more for all that wait, not by one for each', { skip: process.platform === 'win32' && 'its git stands in as a shell script' }, async (t) => {
  const names = [...'abcdefghij'].map((name) => `src/${name}.ts`);
  const world = await makeWorld(Object.fromEntries(names.map((name) => [name, START])), ['alice']);
  const relay = await startRelay(world.dir, 'git-token');
  const [bin, log, hold] = ['bin', 'log', 'hold'].map((name) => join(world.dir, name));
  const alice = developer('alice', world.clones.alice, relay, 'git-token', { COOP_SHARE_CODE: 'true', PATH: `${bin}${delimiter}${process.env.PATH}` });
  let socket;
  t.after(async () => {
    rmSync(hold, { force: true });
    socket?.close();
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  // A git that says nothing of the attributes while `hold` is there.
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" check-attr "*" filter "*) echo asked >> '${log}'; while [ -e '${hold}' ]; do sleep 0.05; done;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  for (const name of names) writeFileSync(join(alice.clone, name), START.replace('return 1', 'return 5'));
  await alice.hook('SessionStart');
  await waitFor(async () => { const { own, connected } = await alice.who(); return connected && own.filter((light) => light.symbols).length === names.length; }, { what: 'her files on the board' });
  const asked = () => readFileSync(log, 'utf8').split('\n').length - 1;
  const before = asked();
  writeFileSync(hold, '');

  const got = [];
  const to = (await alice.who()).clientId;
  // Only now: the relay closes a connection that has not said hello in 5 seconds.
  socket = new WebSocket(relay.url);
  socket.addEventListener('message', ({ data }) => got.push(JSON.parse(data)));
  await waitFor(() => socket.readyState === 1, { what: 'the relay' });
  const send = (message) => socket.send(JSON.stringify(message));
  send({ t: 'hello', v: 1, room: roomFor(await repoKey(alice.clone)), token: 'git-token', clientId: 'by-hand-0001', user: 'bob' });
  // Of the last one git is asked nothing: once it is answered, all the others have been asked for.
  for (const [i, path] of [...names, 'src/none.ts'].entries()) send({ t: 'code-request', to, id: `request-${String(i).padStart(6, '0')}`, path, symbol: '', want: 'text' });
  const answers = () => got.filter((message) => message.t === 'code-reply');
  await waitFor(() => answers().some(({ path }) => path === 'src/none.ts'), { what: 'the last request to come' });
  assert.equal(answers().length, 1);
  rmSync(hold);
  await waitFor(() => answers().length === names.length + 1, { what: 'the files' });
  assert.deepEqual(answers().slice(1).map(({ path, text }) => [path, /return 5/.test(text)]).sort(), names.map((name) => [name, true]));
  assert.ok(asked() - before <= 2, `${asked() - before} git processes for ${names.length} files`);
});

test('whether a branch has all of the one that teammates built on is asked once a commit, not for each file and each of them (#399)', async (t) => {
  const paths = Array.from({ length: 8 }, (_, i) => `src/part${i}.ts`);
  const trace = join(mkdtempSync(join(tmpdir(), 'coop-trace-')), 'trace');
  t.after(() => rmSync(join(trace, '..'), { recursive: true, force: true }));
  const w = await setup(t, ['alice', 'bob', 'carol'], Object.fromEntries(paths.map((path) => [path, FILES[LIST]])), { alice: { GIT_TRACE2: trace } });
  const { alice, bob, carol } = w;
  const commit = async (text) => {
    for (const path of paths) writeFileSync(join(alice.clone, path), text);
    await w.commit(alice);
  };
  const sees = (dev, branch) => waitFor(async () => (await alice.who()) && (await dev.who()).peers.some((p) => p.branch === branch && p.lights.length === paths.length), { what: `${dev.name} to see ${branch}` });
  await commit(TWO);
  for (const dev of [bob, carol]) {
    await sees(dev, 'feat/alice');
    await w.adopt(dev, '--all', '--from', 'alice');
    await w.commit(dev);
  }
  await commit(TWO.replaceAll('OfAll', 'OfEach'));
  await git(alice.clone, 'checkout', '-q', '-b', 'feat/other', 'origin/main');
  const log = () => readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8');
  const commitAndAnswer = async (text) => {
    const before = log().length;
    await commit(text);
    await waitFor(async () => (await alice.who()) && ['bob', 'carol'].every((name) => paths.every((path) => log().slice(before).includes(`code: sent ${path} (text) to ${name}`))), { what: 'both to ask for every file' });
  };
  // Answered too, or on a slow machine what is asked for this commit counts for the next one.
  await commitAndAnswer(FILES[LIST].replace('third,', 'thirdOfAll,'));
  const from = readFileSync(trace, 'utf8').length;
  await commitAndAnswer(FILES[LIST].replace('third,', 'thirdOfThem,'));
  const asked = readFileSync(trace, 'utf8').slice(from).split('\n').flatMap((line) => / start .*?( (?:--literal-pathspecs )?(?:log .*(?:--first-parent| -g )|merge-tree |diff .*\.\.\.).*)/.exec(line)?.[1] ?? []);
  assert.ok(paths.every((path) => asked.some((line) => / log /.test(line) && line.endsWith(` ${path}`))), asked.join('\n'));
  assert.deepEqual(asked.filter((line, i) => asked.indexOf(line) !== i), []);
});

test('a teammate who asks while the scan reads a new commit waits for the same answer of git (#143)', { skip: process.platform === 'win32' && 'the git of this test is a shell script' }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coop-held-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const [held, looks] = [join(bin, 'held'), join(bin, 'looks')];
  writeFileSync(looks, '');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"log -n 500 -g"*) echo >> '${looks}'; while [ -e '${held}' ]; do sleep 0.05; done;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  const w = await setup(t, ['alice', 'bob'], undefined, { alice: { PATH: `${bin}${delimiter}${process.env.PATH}` } });
  const { alice, bob } = w;
  writeFileSync(join(alice.clone, LIST), TWO);
  await waitFor(async () => (await alice.who()) && (await bob.who()).peers[0]?.lights.length, { what: 'her change on the board' });
  const count = () => readFileSync(looks, 'utf8').length;
  const before = count();
  writeFileSync(held, '');
  await w.commit(alice);
  const scan = alice.who();
  await waitFor(() => count() > before, { what: 'the scan to read the commit' });
  const shown = bob.coop('show', LIST, '--from', 'alice');
  // A look of its own would start within this second.
  await waitFor(() => count() > before + 1, { timeoutMs: 1_000 }).catch(() => {});
  rmSync(held);
  assert.match((await shown).stdout, /OfAll/);
  await scan;
  assert.equal(count() - before, 1);
});

test('git is asked once which files are in conflict for all who ask before it is, and again for who asks later (#327)', async (t) => {
  const names = ['src/a b.ts', 'src/[c].ts', 'src/é.ts'];
  const world = await makeWorld(Object.fromEntries(names.map((name) => [name, START])), ['alice']);
  const { alice } = world.clones;
  const trace = join(world.dir, 'trace');
  t.after(() => {
    delete process.env.GIT_TRACE2;
    world.cleanup();
  });
  const commit = async (value) => {
    for (const name of names) writeFileSync(join(alice, name), START.replace('return 1', `return ${value}`));
    await git(alice, 'commit', '-qam', String(value));
  };
  await git(alice, 'checkout', '-qb', 'other');
  await commit(5);
  await git(alice, 'checkout', '-q', 'feat/alice');
  await commit(6);
  await gitResult(alice, ['merge', 'other']);
  const ask = () => Promise.all([...names, 'src'].map((name) => isUnmerged(alice, name)));
  process.env.GIT_TRACE2 = trace;
  assert.deepEqual(await ask(), [true, true, true, false]);
  assert.equal(readFileSync(trace, 'utf8').split('\n').filter((line) => / start .*ls-files/.test(line)).length, 1);
  await git(alice, 'add', names[0]);
  assert.deepEqual(await ask(), [false, true, true, false]);
});

test('the commit that an amend replaced is read once for all edits of a file that a teammate still has from it (#461)', async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'git-token');
  const trace = join(world.dir, 'trace');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'git-token', { COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '20000', ...(name === 'alice' ? { GIT_TRACE2: trace } : {}) }));
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  const change = (dev, from, to) => writeFileSync(join(dev.clone, FILE), readFileSync(join(dev.clone, FILE), 'utf8').replace(from, to));
  change(alice, 'return 1', 'return 5');
  await git(alice.clone, 'commit', '-qam', 'work');
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD');
  const old = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  change(bob, 'return 2', 'return 3');
  await git(bob.clone, 'commit', '-qam', 'work');
  change(alice, 'return 5', 'return 6');
  await git(alice.clone, 'commit', '-qa', '--amend', '--no-edit');
  await bob.hook('SessionStart');
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.length), { what: 'what he changed' });
  for (const to of [7, 8]) assert.doesNotMatch((await alice.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: 'return 6', new_string: `return ${to}` } })).stdout, /"deny"/);
  const read = readFileSync(trace, 'utf8').split('\n').filter((line) => / start /.test(line) && line.includes(`cat-file blob ${old.slice(0, 12)}`));
  assert.equal(read.length, 1, read.join('\n'));
});

test('a file is read once at a commit, and again at a name that moves or a commit that was not here yet (#325)', async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const seed = join(world.dir, 'seed');
  const next = START.replace('return 1', 'return 5');
  writeFileSync(join(seed, FILE), next);
  await git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'commit', '-qam', 'next');
  const [first, second] = [await baseCommit(alice), (await git(seed, 'rev-parse', 'HEAD')).trim()];
  const read = () => Promise.all([first, second, 'HEAD'].map((commit) => fileAt(alice, commit, FILE)));
  assert.deepEqual(await read(), [START, null, START]);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice, 'pull', '-q', '--rebase', 'origin', 'main');
  assert.deepEqual(await read(), [START, next, next]);
  // Without its repository git answers nothing.
  renameSync(join(alice, '.git'), join(alice, 'away'));
  assert.deepEqual(await read(), [START, next, null]);
});

test('git is asked once for the commit that two come from, and again for a name that moves or a commit that was not here yet (#385)', async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice', 'bob']);
  const { alice, bob } = world.clones;
  const trace = join(world.dir, 'trace');
  t.after(() => {
    delete process.env.GIT_TRACE2;
    world.cleanup();
  });
  const commit = async (clone) => {
    await git(clone, 'commit', '-q', '--allow-empty', '-m', 'one more');
    return (await git(clone, 'rev-parse', 'HEAD')).trim();
  };
  const [start, a, b] = [(await git(alice, 'rev-parse', 'HEAD')).trim(), await commit(alice), await commit(bob)];
  process.env.GIT_TRACE2 = trace;
  const asked = () => readFileSync(trace, 'utf8').split('\n').filter((line) => / start .*merge-base/.test(line)).length;
  // Not here yet, then fetched.
  assert.equal(await commonBase(alice, a, b), null);
  await git(alice, 'fetch', '-q', bob, 'HEAD');
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => commonBase(alice, a, b))), [start, start, start]);
  assert.equal(await commonBase(alice, a, b), start);
  assert.equal(asked(), 2);
  assert.equal(await commonBase(alice, 'HEAD', b), start);
  await git(alice, 'reset', '-q', '--hard', b);
  assert.equal(await commonBase(alice, 'HEAD', b), b);
});

test('files are read ahead in groups that the cache holds, each as git gives it alone, and none is missing because git failed (#365)', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${i}.ts`, `${i}\n`]));
  const texts = { ...many, 'crlf.ts': 'a\r\nb\r\n', 'é b.ts': '\ufeffno line end', 'empty.ts': '', 'long.ts': 'long\n'.repeat(30_000), 'new.ts': null };
  const world = await makeWorld({ ...Object.fromEntries(Object.entries(texts).filter(([, text]) => text !== null)), 'binary.ts': Buffer.from([0, 255, 10]), 'latin.ts': Buffer.from(`${'\xe9'.repeat(5)}x blob 50`, 'latin1') }, ['alice']);
  const { alice } = world.clones;
  const trace = join(world.dir, 'trace');
  t.after(() => {
    delete process.env.GIT_TRACE2;
    world.cleanup();
  });
  const commit = async (path, text) => {
    writeFileSync(join(alice, path), text);
    await git(alice, 'add', '-A');
    await git(alice, 'commit', '-qm', path);
    return (await git(alice, 'rev-parse', 'HEAD')).trim();
  };
  const commits = [await baseCommit(alice), await commit('new.ts', 'new\n')];
  const read = async (paths, at = commits) => {
    const found = [];
    for await (const { path } of readTogether(alice, at, paths.map((path) => ({ path })))) found.push([path, ...(await Promise.all(at.map((commit) => fileAt(alice, commit, path))))]);
    return found;
  };
  // Some are known already, from the look at one of the commits before.
  await read(Object.keys(texts), [commits[0]]);
  process.env.GIT_TRACE2 = trace;
  assert.deepEqual(await read(Object.keys(texts)), Object.entries(texts).map(([path, text]) => [path, text, text ?? 'new\n']));
  delete process.env.GIT_TRACE2;
  const started = readFileSync(trace, 'utf8').split('\n').filter((line) => / start /.test(line));
  // What is too long to be kept is read again.
  assert.deepEqual(['cat-file --batch', 'cat-file blob'].map((command) => started.filter((line) => line.includes(` ${command}`)).length), [3, 2], started.join('\n'));
  // git gives no sizes to go by where something is not text: then one after the other.
  assert.deepEqual(await read(['binary.ts', 'f1.ts']), [['binary.ts', '\0\ufffd\n', '\0\ufffd\n'], ['f1.ts', '1\n', '1\n']]);
  // Its end reads as what git says before the next file, just where the sizes would lead.
  assert.deepEqual(await read(['latin.ts', 'f1.ts'], [commits[0]]), [['latin.ts', '\ufffd\ufffd\ufffd\ufffd\ufffdx blob 50'], ['f1.ts', '1\n']]);
  const last = [await commit('f1.ts', 'last\n')];
  renameSync(join(alice, '.git'), join(alice, 'away'));
  assert.deepEqual(await read(['f1.ts'], last), [['f1.ts', null]]);
  renameSync(join(alice, 'away'), join(alice, '.git'));
  assert.deepEqual(await read(['f1.ts'], last), [['f1.ts', 'last\n']]);
});

test('a link that leads round in a circle, new or in place of a file git has, does not hide the rest', { skip: process.platform === 'win32' && 'a link there needs rights of its own' }, async (t) => {
  const world = await makeWorld({ [FILE]: START, 'b.ts': 'b\n' }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  writeFileSync(join(alice, 'new.ts'), 'x\n');
  symlinkSync('round', join(alice, 'round'));
  rmSync(join(alice, 'b.ts'));
  symlinkSync('b.ts', join(alice, 'b.ts'));
  assert.deepEqual([(await treeStatus(alice)).untracked, await untrackedFiles(alice)], [['new.ts', 'round'], ['new.ts', 'round']]);
});

test('one git status gives branch, HEAD and new files, in a repository without commits and in a merge with conflicts too', async (t) => {
  const world = await makeWorld({ 'a b.txt': 'one\n' }, ['alice']);
  t.after(() => world.cleanup());
  const empty = join(world.dir, 'empty');
  await git(world.dir, 'init', '-q', '--initial-branch=start', empty);
  writeFileSync(join(empty, 'x'), '');
  const none = await treeStatus(empty);
  assert.deepEqual([none.branch, none.head, none.untracked], ['start', null, ['x']]);

  const { alice } = world.clones;
  const write = async (text) => {
    writeFileSync(join(alice, 'a b.txt'), text);
    await git(alice, 'commit', '-qam', text.trim());
  };
  const base = await baseCommit(alice);
  await git(alice, 'checkout', '-qb', 'other');
  await write('other\n');
  await git(alice, 'checkout', '-q', 'feat/alice');
  await write('mine\n');
  await gitResult(alice, ['merge', 'other']);
  const conflicted = await treeStatus(alice);
  assert.equal(conflicted.branch, 'feat/alice');
  assert.deepEqual(await changedFiles(alice, base), { files: ['a b.txt'], gone: [], added: [] });
  // Its path is read from the line too: a change there is a change of state.
  utimesSync(join(alice, 'a b.txt'), 1, 1);
  assert.notEqual((await treeStatus(alice)).state, conflicted.state);
});

test('a scan leaves the index alone, and files only written again as they were are no change', async (t) => {
  const names = ['a.txt', 'bin', 'bin2', 'gone', 'mode', 'same.txt'];
  const world = await makeWorld(Object.fromEntries(names.map((name) => [name, name.startsWith('bin') ? 'x\0y' : `${name}\n`])), ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const base = await baseCommit(alice);
  const index = () => (({ ino, mtimeMs }) => [ino, mtimeMs])(statSync(join(alice, '.git/index')));
  const again = (name) => {
    writeFileSync(join(alice, name), readFileSync(join(alice, name)));
    utimesSync(join(alice, name), 1, 1);
  };
  const before = index();
  for (const name of ['same.txt', 'bin']) again(name);
  assert.deepEqual(await changedFiles(alice, base), { files: [], gone: [], added: [] });
  assert.equal(await treeDiff(alice, base, [], false), '');
  writeFileSync(join(alice, 'a.txt'), 'other\n');
  writeFileSync(join(alice, 'bin2'), 'x\0z');
  rmSync(join(alice, 'gone'));
  assert.deepEqual(await changedFiles(alice, base), { files: ['a.txt', 'bin2', 'gone'], gone: ['gone'], added: [] });
  const diff = await treeDiff(alice, base, [], false);
  assert.deepEqual(diff.match(/^diff --git .*/gm), ['a.txt', 'bin2', 'gone'].map((name) => `diff --git a/${name} b/${name}`));
  assert.deepEqual(index(), before, 'the index was not written');

  // What git lists in other ways: a mode, a rename, a file only announced to git, an empty one.
  const moved = process.platform === 'win32' ? 'moved to.txt' : 'moved\tto.txt'; // Windows has no tab in a name.
  await git(alice, 'mv', 'same.txt', moved);
  await git(alice, 'update-index', '--chmod=+x', 'mode');
  if (process.platform !== 'win32') chmodSync(join(alice, 'mode'), 0o755);
  for (const [name, text] of [['announced', 'new\n'], ['empty', '']]) {
    writeFileSync(join(alice, name), text);
    await git(alice, 'add', '-N', name);
  }
  assert.deepEqual(await changedFiles(alice, base), { files: ['a.txt', 'announced', 'bin2', 'empty', 'gone', 'mode', moved, 'same.txt'], gone: ['gone', 'same.txt'], added: ['announced', 'empty', moved] });
});

test('a file with another time than git has of it, as most in a new worktree, is read once and not at every look', async (t) => {
  const world = await makeWorld({ [FILE]: START, 'src/b.ts': START, '.gitattributes': '*.ts filter=seen\n' }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const [log, index, copy, file] = [join(world.dir, 'log'), join(alice, '.git/index'), join(alice, '.git/coop/scan.index'), join(alice, FILE)];
  const base = await baseCommit(alice);
  // git runs this for each file it reads, and the hook whenever an index is written.
  const say = (what) => `echo ${what} >> '${log.replaceAll('\\', '/')}'`;
  await git(alice, 'config', 'filter.seen.clean', `${say('read')}; cat`);
  mkdirSync(join(alice, '.git/hooks'), { recursive: true });
  writeFileSync(join(alice, '.git/hooks/post-index-change'), `#!/bin/sh\n${say('hook')}\n`, { mode: 0o755 });
  mkdirSync(join(alice, '.git/coop'));
  for (const name of [FILE, 'src/b.ts']) utimesSync(join(alice, name), 1, 1);
  const said = () => readFileSync(log, 'utf8').trim().split('\n');
  const look = async () => {
    await treeStatus(alice);
    return (await changedFiles(alice, base)).files;
  };
  const written = () => (({ ino, mtimeMs }) => [ino, mtimeMs])(statSync(index));
  /** A look with a new copy of the index: until it is there a look uses git's own. */
  const settled = async () => {
    await waitFor(() => !existsSync(`${copy}.new`), { what: 'the end of an earlier copy' });
    rmSync(copy, { force: true });
    await waitFor(async () => (await look(), existsSync(copy)), { what: 'the copy' });
    return look();
  };
  const once = async () => {
    const before = written();
    assert.deepEqual(await settled(), []);
    // The copy is made once more a moment later: that may fall into one of these looks.
    const more = [];
    for (let i = 0; i < 3; i++) {
      const reads = said().length;
      assert.deepEqual(await look(), []);
      more.push(said().length - reads);
    }
    assert.equal(Math.min(...more), 0, `${more} files read`);
    assert.ok(!said().includes('hook'));
    assert.deepEqual(written(), before, "git's own index was not written");
  };
  await once();
  // Here git has the right time of the files, in an index that is no newer than they are: git reads them again then too.
  await gitResult(alice, ['-c', 'core.hooksPath=.git/coop', 'update-index', '--refresh']);
  utimesSync(index, 1, 1);
  await once();
  writeFileSync(file, START.replace('return 1', 'return 5'));
  assert.deepEqual(await look(), [FILE]);
  // What git is told counts at the next look, and so does that the copy is gone.
  writeFileSync(join(alice, 'src/new.ts'), START);
  await git(alice, 'add', 'src/new.ts');
  assert.deepEqual(await look(), [FILE, 'src/new.ts']);
  assert.deepEqual(await settled(), [FILE, 'src/new.ts']);
  rmSync(copy);
  assert.deepEqual(await look(), [FILE, 'src/new.ts']);
  await waitFor(() => existsSync(copy), { what: 'another copy' });
  rmSync(copy);
  utimesSync(index, Date.now() / 1000 + 60, Date.now() / 1000 + 60);
  assert.deepEqual(await look(), [FILE, 'src/new.ts']);
  assert.ok(!existsSync(copy) && !existsSync(`${copy}.new`), 'no copy that is as old as the files');

  // Changed in the very second in which git wrote its index, with the same size: only the time of the index says that the text has to be looked at.
  await git(alice, 'config', 'core.trustctime', 'false');
  await git(alice, 'config', 'core.checkStat', 'minimal');
  await git(alice, 'commit', '-qam', 'work');
  const { mtimeMs } = statSync(file);
  writeFileSync(file, START);
  for (const path of [file, index]) utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  assert.deepEqual(await settled(), ['src/new.ts']);
});

test('a look for new files opens no folder that is as it was, and misses no new file (#1081)', { skip: process.platform === 'win32' && "a folder's time is not relied on there" }, async (t) => {
  const world = await makeWorld({ [FILE]: START, 'lib/deep/b.ts': START }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const trace = join(world.dir, 'trace');
  mkdirSync(join(alice, '.git/coop'));
  /** The new files that a look finds, and how many folders git opened for it; undefined where it opens every one. */
  const look = async () => {
    rmSync(trace, { force: true });
    Object.assign(process.env, { GIT_TRACE2_EVENT: trace, GIT_TRACE2_EVENT_NESTING: '9' });
    try {
      const { untracked } = await treeStatus(alice);
      return { untracked, opened: readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).find(({ key }) => key === 'opendir')?.value };
    } finally {
      delete process.env.GIT_TRACE2_EVENT;
      delete process.env.GIT_TRACE2_EVENT_NESTING;
    }
  };
  const still = () => waitFor(async () => Number((await look()).opened) === 0, { what: 'a look that opens no folder' });
  await still();
  const write = (path, text = START) => (mkdirSync(dirname(join(alice, path)), { recursive: true }), writeFileSync(join(alice, path), text));
  write('lib/deep/new.ts');
  assert.deepEqual(await look(), { untracked: ['lib/deep/new.ts'], opened: '1' });
  write('other/deep/new.ts');
  assert.deepEqual((await look()).untracked, ['lib/deep/new.ts', 'other/deep/new.ts']);
  write('.gitignore', 'deep\n');
  assert.deepEqual((await look()).untracked, ['.gitignore']);
  rmSync(join(alice, '.gitignore'));
  rmSync(join(alice, 'lib/deep/new.ts'));
  assert.deepEqual((await look()).untracked, ['other/deep/new.ts']);
  // git has it now, and then no more: its folder is as it was.
  await git(alice, 'add', 'other');
  assert.deepEqual((await look()).untracked, []);
  await still();
  await git(alice, 'rm', '-q', '--cached', 'other/deep/new.ts');
  assert.deepEqual((await look()).untracked, ['other/deep/new.ts']);
  // git compares whole seconds: a folder that changed again in the second in which the copy was made, and has the time it had.
  await still();
  const { mtimeMs } = statSync(join(alice, '.git/coop/scan.index'));
  assert.equal(mtimeMs % 1000, 0, 'as old as the moment in which git began to open the folders');
});

test('the git behind Apple’s launcher is used directly, and when it is gone the launcher is back', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-git-'));
  const before = { PATH: process.env.PATH, GIT_EXEC_PATH: process.env.GIT_EXEC_PATH };
  t.after(() => {
    for (const [name, value] of Object.entries(before)) value === undefined ? delete process.env[name] : (process.env[name] = value);
    removeTree(dir);
  });
  const real = join((await gitResult(dir, ['--exec-path'])).stdout.trim(), 'git');
  const tools = join(dir, 'tools');
  mkdirSync(tools);
  symlinkSync(real, join(tools, 'git'));
  // Another git first on PATH (Homebrew's, a wrapper) is the developer's choice.
  process.env.PATH = `${tools}:/usr/bin:/bin`;
  assert.equal(await findGit(), 'git');
  // The launcher's git, made to answer with a place that can be moved.
  process.env.PATH = '/usr/bin:/bin';
  process.env.GIT_EXEC_PATH = tools;
  assert.equal(await findGit(), join(tools, 'git'));
  renameSync(tools, join(dir, 'moved'));
  const answers = await Promise.all([gitResult(dir, ['version']), gitResult(dir, ['hash-object', '--stdin'], { input: 'one\n' })]);
  assert.deepEqual(answers.map((answer) => answer.code), [0, 0]);
  assert.equal(answers[1].stdout.trim(), '5626abf0f72e58d7a153368ba57db4c673c0e171', 'its input is sent again');
  // Found again where it is now.
  process.env.GIT_EXEC_PATH = join(dir, 'moved');
  assert.equal(await findGit(), join(dir, 'moved', 'git'));
});

test('git processes run a few at a time, and all of them run', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-many-'));
  t.after(() => removeTree(dir));
  const log = join(dir, 'log');
  writeFileSync(join(dir, 'git'), `#!/bin/sh\necho start >> '${log}'\nsleep 0.1\necho end >> '${log}'\n`, { mode: 0o755 });
  // In a process of its own: here an earlier test may have found another git.
  const child = `
    const { gitResult } = await import(${JSON.stringify(new URL('../packages/daemon/src/git.ts', import.meta.url).href)});
    await Promise.all(Array.from({ length: 30 }, () => gitResult('.', ['version'])));
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', child], { stdio: 'ignore', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  let [now, most, ended] = [0, 0, 0];
  for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
    now += line === 'start' ? 1 : -1;
    if (line === 'end') ended++;
    most = Math.max(most, now);
  }
  assert.equal(ended, 31, 'the 30, and the one that asks for core.fsmonitor');
  assert.ok(most > 1 && most <= MAX_GIT_AT_ONCE, `${most} at once`);
});

test('a base commit downloads nothing in a partial clone, and a lock left by a killed git does not stop it', async (t) => {
  const world = await makeWorld({ 'a.txt': 'a\n', 'far/b.txt': 'b\n' }, []);
  t.after(() => world.cleanup());
  const origin = join(world.dir, 'origin.git');
  await git(origin, 'config', 'uploadpack.allowFilter', 'true');
  const clone = join(world.dir, 'partial');
  await git(world.dir, ...CLONE, '--filter=blob:none', '--sparse', pathToFileURL(origin).href, clone);
  const missing = async () => (await git(clone, 'rev-list', '--objects', '--all', '--missing=print')).match(/^\?.*/gm)?.length;
  assert.equal(await missing(), 1);
  const index = join(clone, '.git', 'test.index');
  writeFileSync(`${index}.lock`, '');
  const commit = await commitWithFiles(clone, 'HEAD', new Map([['a.txt', 'theirs\n']]), 'base', index);
  assert.equal(await git(clone, 'show', `${commit}:a.txt`), 'theirs\n');
  assert.equal(await missing(), 1);
});

test('a base commit has each file as it was given, with one git process more for each and a few for all of them (#352)', async (t) => {
  const odd = process.platform === 'win32' ? [] : [':odd.sh', '"q" y.sh', 'new\nline.sh', '*.sh'];
  const kept = ['src/plain.ts', 'run.sh', 'a,b.sh', 'é.sh', '-n.sh', ...odd];
  const world = await makeWorld(Object.fromEntries([...kept, 'gone.ts', 'was/a.ts', 'was/b.ts', 'flat'].map((name) => [name, `old ${name}\n`])), ['alice']);
  const { alice } = world.clones;
  const trace = join(world.dir, 'trace');
  t.after(() => {
    delete process.env.GIT_TRACE2;
    world.cleanup();
  });
  await git(alice, 'update-index', '--chmod=+x', '--', ...kept.slice(1));
  const link = (await git(alice, 'rev-parse', 'HEAD:flat')).trim();
  await git(alice, 'update-index', '--add', '--cacheinfo', `120000,${link},link`);
  await git(alice, 'commit', '-qm', 'modes');
  // No space before the slash: git on Windows refuses such a name.
  const many = Array.from({ length: 300 }, (_, i) => `many/${'long '.repeat(20)}one/${i}.ts`);
  const files = new Map([...kept, 'link', 'new.sh', 'flat/in.ts'].map((name) => [name, `theirs ${name}\n`]));
  for (const name of ['gone.ts', 'never.ts', 'was/a.ts', 'was/b.ts', 'flat']) files.set(name, null);
  // A file where a folder was, all of which is gone.
  files.set('was', 'now a file\n');
  const index = join(alice, '.git', 'test.index');
  // The first git of a process is preceded by one that asks for core.fsmonitor.
  await gitResult(alice, ['version']);
  process.env.GIT_TRACE2 = trace;
  const commit = await commitWithFiles(alice, 'HEAD', files, 'base', index);
  const started = readFileSync(trace, 'utf8').split('\n').filter((line) => / start /.test(line) && !line.includes('hash-object'));
  assert.equal(started.length, 6, 'read-tree, ls-tree, update-index for what is gone and for what is not, write-tree, commit-tree');
  // The hash of a text is what git stores it under: mode and hash say all of a file.
  const listed = (await git(alice, 'ls-tree', '-r', '-z', commit)).split('\0').filter(Boolean).map((line) => [line.slice(line.indexOf('\t') + 1), line.slice(0, line.indexOf('\t'))]);
  const modes = { link: '120000', ...Object.fromEntries(kept.slice(1).map((name) => [name, '100755'])) };
  const expected = [];
  for (const [name, text] of files) if (text !== null) expected.push([name, `${modes[name] ?? '100644'} blob ${(await gitResult(alice, ['hash-object', '--stdin'], { input: text })).stdout.trim()}`]);
  assert.deepEqual(new Map(listed), new Map(expected));
  // More names than one command line holds.
  const next = await commitWithFiles(alice, commit, new Map(many.map((name, i) => [name, `${i % 9}\n`])), 'many', index);
  assert.equal((await git(alice, 'ls-tree', '-r', '--name-only', next)).split('\n').filter((name) => name.startsWith('many/')).length, 300);
  // All of them, or no commit.
  assert.equal(await commitWithFiles(alice, 'HEAD', new Map([['src/plain.ts', 'x\n'], ['flat/in.ts', 'in a file that stays\n']]), 'base', index), null);
});

test('coop adopt --all starts no git for each file once it is written (#352), and coop restack none to read it (#365)', async (t) => {
  const names = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`);
  const world = await makeWorld(Object.fromEntries(names.map((name) => [name, START])), ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'git-token');
  const trace = join(world.dir, 'trace');
  const alice = developer('alice', world.clones.alice, relay, 'git-token', { GIT_TRACE2: trace, COOP_CODE_TIMEOUT_MS: '30000' });
  const bob = developer('bob', world.clones.bob, relay, 'git-token', { COOP_SHARE_CODE: 'true' });
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  await Promise.all([alice.hook('SessionStart'), bob.hook('SessionStart')]);
  for (const [i, name] of names.entries()) writeFileSync(join(bob.clone, name), START.replace('return 1', `return ${i}0`));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.length === 12), { what: 'his 12 files' });

  let before = readFileSync(trace, 'utf8').length;
  const started = () => readFileSync(trace, 'utf8').slice(before).split('\n').filter((line) => / start /.test(line));
  const count = (command) => started().filter((line) => line.includes(` ${command} `)).length;
  const { files } = JSON.parse((await alice.coop('adopt', '--all', '--from', 'bob', '--json')).stdout);
  assert.deepEqual(files.map((file) => [file.path, file.state]), names.toSorted().map((name) => [name, 'taken']));
  for (const [i, name] of names.entries()) assert.equal(readFileSync(join(alice.clone, name), 'utf8'), START.replace('return 1', `return ${i}0`));
  assert.deepEqual(['ls-tree', 'update-index --add', 'show'].map(count), [1, 1, 0], started().join('\n'));

  writeFileSync(join(alice.clone, names[0]), START.replace('return 1', 'return 00').replace('return 2', 'return 3'));
  for (const { clone } of [alice, bob]) await git(clone, 'commit', '-qam', 'work');
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q');
  before = readFileSync(trace, 'utf8').length;
  const done = JSON.parse((await alice.coop('restack', '--json')).stdout);
  assert.deepEqual([done.status, done.files.filter((file) => file.landed).length], ['done', 12], done.error);
  assert.equal(readFileSync(join(alice.clone, names[0]), 'utf8'), START.replace('return 1', 'return 00').replace('return 2', 'return 3'));
  for (const command of ['show', 'merge-base']) assert.ok(count(command) < 12, `${command}: ${started().join('\n')}`);
});

test('what is done a few at a time comes in order, and the first failure is that of the first item', async () => {
  const [items, begun] = [['a', 'b', 'c', 'd', 'e'], []];
  const ends = new Map();
  const turns = inTurn(items, (item) => new Promise((resolve, reject) => (begun.push(item), ends.set(item, { resolve, reject }))), 3);
  const first = turns.next();
  assert.deepEqual(begun, ['a', 'b', 'c']);
  // The later ones end first, one of them badly.
  ends.get('c').reject(new Error('c'));
  ends.get('b').resolve(2);
  ends.get('a').resolve(1);
  assert.deepEqual((await first).value, ['a', 1]);
  items.push('f');
  assert.deepEqual((await turns.next()).value, ['b', 2]);
  assert.deepEqual(begun, ['a', 'b', 'c', 'd']);
  ends.get('d').reject(new Error('d'));
  await assert.rejects(turns.next(), /^Error: c$/);
});

test('a scan of a partial clone downloads nothing of what main changed since the branch left it', async (t) => {
  const world = await makeWorld({ [FILE]: START, 'src/far.ts': START }, []);
  const relay = await startRelay(world.dir, 'git-token');
  await git(join(world.dir, 'origin.git'), 'config', 'uploadpack.allowFilter', 'true');
  const clone = join(world.dir, 'partial');
  await git(world.dir, ...CLONE, '--filter=blob:none', pathToFileURL(join(world.dir, 'origin.git')).href, clone);
  const alice = developer('alice', clone, relay, 'git-token');
  t.after(async () => {
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  await git(clone, 'checkout', '-qb', 'feat/alice');
  const seed = join(world.dir, 'seed');
  writeFileSync(join(seed, 'src/far.ts'), START.replace('return 1', 'return 8'));
  await git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'commit', '-qam', 'far');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(clone, 'fetch', '-q');
  const missing = async () => (await git(clone, 'rev-list', '--objects', '--all', '--missing=print')).match(/^\?.*/gm)?.length;
  const own = async () => (await alice.who()).own.map((light) => light.path);
  assert.equal(await missing(), 1);
  assert.deepEqual(await own(), []);
  writeFileSync(join(clone, FILE), START.replace('return 1', 'return 5'));
  assert.deepEqual(await own(), [FILE]);
  assert.equal(await missing(), 1);
  // On disk as main has it, and not in the index: nothing unmerged.
  // Not with `git restore`: on Windows it does not find the file that it has just downloaded itself.
  writeFileSync(join(clone, 'src/far.ts'), await git(clone, 'show', 'origin/main:src/far.ts'));
  assert.deepEqual(await own(), [FILE]);
});

test('asked about some files, git says of each what it says in the whole list, whatever its name and its line ends', async (t) => {
  const odd = process.platform === 'win32' ? [] : [':odd.ts', ':(top)x', '"q" y.txt', 'new\nline.txt', 'cr\r', '*'];
  const names = [FILE, 'src/binary', 'src/crlf.ts', 'src/[id].ts', '-n', ...odd];
  const text = (name, now) => `${now} ${name}${name === 'src/binary' ? '\0' : ''}${name === FILE ? '' : '\r'}\n`;
  const world = await makeWorld(Object.fromEntries([...names, 'other.txt'].flatMap((name) => [[name, text(name, 'old')], [`${name}.same`, text(name, 'old')]])), ['alice']);
  t.after(() => world.cleanup());
  const seed = join(world.dir, 'seed');
  for (const name of [...names, 'other.txt']) for (const file of [name, `${name}.same`]) writeFileSync(join(seed, file), text(name, 'new'));
  const as = ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid'];
  await git(seed, ...as, 'commit', '-qam', 'new');
  // Two names that git cannot be asked for: in bytes that are not UTF-8, and an accent that macOS composes.
  const blob = (await git(seed, 'rev-parse', 'HEAD:other.txt')).trim();
  const entry = (name) => Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from('\n')]);
  const strange = [Buffer.from('caf\xe9', 'latin1'), Buffer.from('cafe\u0301')];
  assert.equal((await run('git', ['update-index', '--index-info'], { cwd: seed, input: Buffer.concat(strange.map(entry)) })).code, 0);
  await git(seed, ...as, 'commit', '-qm', 'strange');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const { alice } = world.clones;
  await git(alice, 'fetch', '-q');
  await git(alice, 'config', 'core.autocrlf', 'true');
  // Each file twice: as main has it by now, and changed here.
  await git(alice, '--literal-pathspecs', 'restore', '--source=origin/main', '--', ...names.map((name) => `${name}.same`));
  for (const name of names) writeFileSync(join(alice, name), 'hers\r\n');
  const all = await changedFiles(alice, 'origin/main');
  assert.deepEqual(all.files, [...names, 'other.txt', 'other.txt.same', 'cafe\u0301', 'caf\uFFFD'].sort());
  const some = await changedFiles(alice, 'origin/main', names.flatMap((name) => [name, `${name}.same`]));
  assert.deepEqual(some.files, [...names].sort());
  // Those, and more than a command line holds, by the whole list.
  for (const more of [['cafe\u0301'], ['caf\uFFFD'], Array.from({ length: 1000 }, (_, i) => `${i}/${'x'.repeat(4000)}`)]) {
    assert.deepEqual(await changedFiles(alice, 'origin/main', [...names, ...more]), all);
  }
});

test('a submodule that is only behind is nothing to commit; a staged one is', async (t) => {
  const world = await makeWorld({ 'a.txt': 'a\n' }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const vendor = join(alice, 'vendor');
  await git(alice, ...CLONE, join(world.dir, 'origin.git'), vendor);
  const commit = (cwd) => git(cwd, '-c', 'user.name=v', '-c', 'user.email=v@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'next');
  const old = (await git(vendor, 'rev-parse', 'HEAD')).trim();
  await commit(vendor);
  writeFileSync(join(alice, '.gitmodules'), '[submodule "vendor"]\n\tpath = vendor\n\turl = ../origin.git\n');
  await git(alice, 'add', '.gitmodules', 'vendor');
  await commit(alice);
  await git(vendor, 'checkout', '-q', old);
  assert.match(await git(alice, 'status', '--porcelain'), /^ M vendor/);
  assert.equal(await isClean(alice), true);
  writeFileSync(join(alice, 'a.txt'), 'mine\n');
  assert.equal(await isClean(alice), false);
  await git(alice, 'checkout', '-q', 'a.txt');
  await git(alice, 'add', 'vendor');
  assert.equal(await isClean(alice), false);
  await git(alice, 'config', 'submodule.vendor.ignore', 'all');
  assert.equal(await isClean(alice), false, 'also one that git is told to ignore');
});

test("a look tells of a submodule's commit at once, and leaves the submodule's index alone (#1081)", async (t) => {
  const world = await makeWorld({ 'a.txt': 'a\n' }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const vendor = join(alice, 'vendor');
  await git(alice, ...CLONE, join(world.dir, 'origin.git'), vendor);
  writeFileSync(join(alice, '.gitmodules'), '[submodule "vendor"]\n\tpath = vendor\n\turl = ../origin.git\n');
  await git(alice, 'add', '.gitmodules', 'vendor');
  await git(alice, 'commit', '-qm', 'vendor');
  mkdirSync(join(alice, '.git/coop'));
  await git(vendor, '-c', 'user.name=alice', '-c', 'user.email=alice@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'next');
  // git would write the time of this file in the index.
  utimesSync(join(vendor, 'a.txt'), 1, 1);
  const index = () => (({ ino, mtimeMs }) => [ino, mtimeMs])(statSync(join(vendor, '.git/index')));
  const before = index();
  const copy = join(alice, '.git/coop/scan.index');
  await waitFor(async () => {
    assert.match((await treeStatus(alice)).state, / SC\.\. .* vendor/);
    return existsSync(copy);
  }, { what: 'the copy' });
  assert.match((await treeStatus(alice)).state, / SC\.\. .* vendor/);
  assert.deepEqual(index(), before);
});

test('a look starts no git in a submodule, and tells of one that is on another commit, unless git is told to ignore that', async (t) => {
  const world = await makeWorld({ 'a.txt': 'a\n' }, ['alice']);
  const trace = join(world.dir, 'trace');
  t.after(() => {
    delete process.env.GIT_TRACE2;
    world.cleanup();
  });
  const { alice } = world.clones;
  const vendor = join(alice, 'vendor');
  await git(alice, ...CLONE, join(world.dir, 'origin.git'), vendor);
  writeFileSync(join(alice, '.gitmodules'), '[submodule "vendor"]\n\tpath = vendor\n\turl = ../origin.git\n');
  await git(alice, 'add', '.gitmodules', 'vendor');
  await git(alice, 'commit', '-qm', 'vendor');
  const head = (await git(alice, 'rev-parse', 'HEAD')).trim();
  /** What a look finds changed, by a daemon that starts now, and how many git processes another git started. */
  const look = async (name) => {
    const fresh = await import(`../packages/daemon/src/git.ts?${name}`);
    rmSync(trace, { force: true });
    process.env.GIT_TRACE2 = trace;
    const { state } = await fresh.treeStatus(alice);
    const { files } = await fresh.changedFiles(alice, head);
    delete process.env.GIT_TRACE2;
    return [files, / S[C.][M.][U.] .* vendor/.test(state), readFileSync(trace, 'utf8').split('\n').filter((line) => / child_start/.test(line)).length];
  };
  writeFileSync(join(vendor, 'a.txt'), 'changed inside\n');
  assert.deepEqual(await look('inside'), [[], false, 0]);
  await git(vendor, '-c', 'user.name=alice', '-c', 'user.email=alice@example.invalid', 'commit', '-qam', 'next');
  assert.deepEqual(await look('moved'), [['vendor'], true, 0]);
  await git(alice, 'config', 'diff.ignoreSubmodules', 'all');
  assert.deepEqual(await look('developer'), [[], false, 0]);
  await git(alice, 'config', '--unset', 'diff.ignoreSubmodules');
  await git(alice, 'config', '-f', '.gitmodules', 'submodule.vendor.ignore', 'all');
  assert.deepEqual(await look('project'), [['.gitmodules'], false, 0]);
});

test('what lies between two changes is not changed, also with diff.interHunkContext', async (t) => {
  const lines = ['1', '2', '3', '4', '5', ''];
  const world = await makeWorld({ 'a.txt': lines.join('\n') }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  await git(alice, 'config', 'diff.interHunkContext', '9');
  writeFileSync(join(alice, 'a.txt'), lines.with(0, 'one').with(4, 'five').join('\n'));
  const { hunks } = await fileHunks(alice, await baseCommit(alice), ['a.txt']);
  assert.deepEqual(hunks.get('a.txt').newRanges, [[1, 1], [5, 5]]);
});

test('signed commits are read the same with log.showSignature', async (t) => {
  const world = await makeWorld({ 'a.txt': 'a\n' }, ['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const key = join(world.dir, 'key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  for (const [name, value] of [['gpg.format', 'ssh'], ['user.signingkey', key], ['commit.gpgsign', 'true']]) await git(alice, 'config', name, value);
  const base = await baseCommit(alice);
  writeFileSync(join(alice, 'a.txt'), 'b\n');
  await git(alice, 'commit', '-qam', 'signed');
  await git(alice, 'checkout', '-qb', 'next');
  const read = async () => [await cameFrom(alice, 'next'), await headMark(alice), await fileSteps(alice, base, 'HEAD', 'a.txt')];
  const before = await read();
  assert.deepEqual(before[0], ['feat/alice', 'main']);
  assert.equal(before[2].length, 1);
  await git(alice, 'config', 'log.showSignature', 'true');
  assert.deepEqual(await read(), before);
});
