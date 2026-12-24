// What a look at the working tree costs in git processes (#149), and that asking git less
// does not make the board older than the files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { baseCommit, changedFiles, findGit, gitResult, MAX_GIT_AT_ONCE, treeDiff, treeStatus } from '../packages/daemon/src/git.ts';
import { developer, git, makeWorld, removeTree, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/a.ts';
const START = 'export function one() {\n  return 1\n}\nexport function two() {\n  return 2\n}\n';

test('a scan starts two git processes when nothing changed, four when something did, and never misses a change', async (t) => {
  const world = await makeWorld({ [FILE]: START, 'src/b c.ts': START }, ['alice']);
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
  await waitFor(async () => (await alice.who()).graph.indexed === 2, { what: 'the code graph' });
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
  assert.deepEqual(await changedFiles(alice, base), { files: ['a b.txt'], gone: [] });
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
  assert.deepEqual(await changedFiles(alice, base), { files: [], gone: [] });
  assert.equal(await treeDiff(alice, base, [], false), '');
  writeFileSync(join(alice, 'a.txt'), 'other\n');
  writeFileSync(join(alice, 'bin2'), 'x\0z');
  rmSync(join(alice, 'gone'));
  assert.deepEqual(await changedFiles(alice, base), { files: ['a.txt', 'bin2', 'gone'], gone: ['gone'] });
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
  assert.deepEqual(await changedFiles(alice, base), { files: ['a.txt', 'announced', 'bin2', 'empty', 'gone', 'mode', moved, 'same.txt'], gone: ['gone', 'same.txt'] });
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
