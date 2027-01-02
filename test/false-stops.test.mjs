// Ordinary git situations where git merges without a conflict, so nobody is stopped (#188). Beside each, the same
// situation with a real clash, which still is.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { branchOnDisk, checkedOutAt } from '../packages/daemon/src/git.ts';
import { developer, git, giveId, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const fn = (name) => `export function ${name}() {\n  const a = 1;\n  const b = 2;\n  return 1;\n}\n\n`;
const A = 'src/a.ts';
const B = 'src/b.ts';
const FILES = { [A]: fn('one') + fn('two') + fn('three'), [B]: fn('b1') + fn('b2') };
const LINE = 'one() {\n  const a = 1;';
const HERS = 'one() {\n  const a = 111;';

/** An edit is asked about once here: on a slow or busy machine a teammate's checkout, a daemon that starts, and a trial merge take longer than their usual limits. */
const SLOW = { COOP_CODE_TIMEOUT_MS: '20000', COOP_TRIAL_WAIT_MS: '20000', COOP_DAEMON_START_MS: '30000' };

async function start(t, { share = true, files = FILES, env = {} } = {}) {
  const world = await makeWorld(files, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  for (const name of ['alice', 'bob']) giveId(world.clones[name], `${name}-checkout`);
  const devs = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', { ...SLOW, ...(name === 'alice' ? env : {}), ...(share ? { COOP_SHARE_CODE: 'true' } : {}) }));
  t.after(async () => {
    for (const dev of devs) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of devs) {
    await dev.hook('SessionStart');
    await waitFor(async () => {
      try {
        const { connected, graph } = await dev.who();
        return connected && graph.available && !graph.indexing;
      } catch {
        // A machine under load can take longer than the wait it gave the daemon: ask again.
        return false;
      }
    }, { timeoutMs: 60_000, what: `${dev.name} on the board` });
  }
  return { world, alice: devs[0], bob: devs[1] };
}

const read = (dev, path) => readFileSync(join(dev.clone, path), 'utf8');
const put = (dev, path, from, to) => writeFileSync(join(dev.clone, path), read(dev, path).replace(from, to));
const commit = (dev) => git(dev.clone, 'commit', '-qam', 'work');
const push = (dev) => git(dev.clone, 'push', '-qf', 'origin', 'HEAD');

/** Waits until `dev` sees `other`'s board as it is now, and `dev`'s own is up to date too. */
async function settled(dev, other) {
  const { own } = await other.who();
  const plain = (lights) => JSON.stringify(lights.map(({ path, touchedAt, commit }) => [path, touchedAt, commit]));
  await waitFor(async () => plain((await dev.who()).peers.find((peer) => peer.user === other.name)?.lights ?? []) === plain(own), { what: `${dev.name} to see ${other.name}'s board` });
}

let sessions = 0;
/** What the stop before this edit says to an agent with nothing told yet, or to the one of `session`; '' when there is none. */
async function told(dev, file, from, to, session = `s${++sessions}`) {
  assert.ok(read(dev, file).includes(from), 'the text to change is there');
  const { json } = await dev.hook('PreToolUse', { session, tool: 'Edit', file, toolInput: { old_string: from, new_string: to } });
  return json?.hookSpecificOutput?.permissionDecision === 'deny' ? json.hookSpecificOutput.permissionDecisionReason : '';
}
const stopped = async (...edit) => (await told(...edit)) !== '';

/** A commit on origin's main; `files` by path. */
async function onMain(world, files, ...options) {
  const seed = join(world.dir, 'seed');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, path)), { recursive: true });
    writeFileSync(join(seed, path), text);
  }
  await git(seed, 'add', '-A');
  await git(seed, '-c', 'user.name=S', '-c', 'user.email=s@example.invalid', 'commit', '-qm', 'main moves', ...options);
  await git(seed, 'push', '-qf', 'origin', 'main');
}

for (const share of [true, false]) {
  test(`two people on one branch: each goes on in the lines they both have, ${share ? 'with' : 'without'} code sharing`, async (t) => {
    const { alice, bob } = await start(t, { share });
    put(alice, A, LINE, HERS);
    await commit(alice);
    await push(alice);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'checkout', '-q', '--detach', 'origin/feat/alice');
    await settled(alice, bob);
    await settled(bob, alice);
    assert.equal(await stopped(alice, A, 'a = 111', 'a = 1112'), false, 'her own line');
    assert.equal(await stopped(bob, A, 'a = 111', 'a = 5'), false, 'a line he has as she has it');

    // She goes on, committed or not: now it is a clash.
    put(alice, A, 'a = 111', 'a = 1112');
    await settled(bob, alice);
    assert.equal(await stopped(bob, A, 'a = 111', 'a = 5'), true, 'not committed');
    await commit(alice);
    await settled(bob, alice);
    assert.equal(await stopped(bob, A, 'a = 111', 'a = 5'), true, 'committed, and not here');
  });

  test(`the other's pushed branch merged into one's own, ${share ? 'with' : 'without'} code sharing`, async (t) => {
    const { alice, bob } = await start(t, { share });
    put(alice, A, LINE, HERS);
    await alice.who();
    await commit(alice);
    await push(alice);
    put(bob, B, 'return 1', 'return 5');
    await commit(bob);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/feat/alice');
    await bob.who();
    // Her daemon has not looked at the working tree since she committed; his merge commit is not known in her checkout.
    await waitFor(async () => {
      const { port, secret } = JSON.parse(readFileSync(join(alice.clone, '.git/coop/daemon.json'), 'utf8'));
      const board = await (await fetch(`http://127.0.0.1:${port}/board`, { headers: { 'x-coop-secret': secret } })).json();
      return board.peers.find((peer) => peer.user === 'bob')?.lights.some((light) => light.path === A && light.commit);
    }, { what: 'alice to see his merge' });
    assert.equal(await stopped(alice, A, 'a = 111', 'a = 1112'), false);
    put(bob, A, 'a = 111', 'a = 5');
    await commit(bob);
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, 'a = 111', 'a = 1112'), true, 'he changed that line after the merge');
  });
}

for (const share of [true, false]) {
  test(`an amend and a rebase: a teammate still on the old commit has nothing of his own in it, ${share ? 'with' : 'without'} code sharing (#461)`, async (t) => {
    const { world, alice, bob } = await start(t, { share });
    put(alice, A, LINE, HERS);
    await commit(alice);
    await push(alice);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
    put(alice, A, 'a = 111', 'a = 112');
    await git(alice.clone, 'commit', '-qa', '--amend', '--no-edit');
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, 'a = 112', 'a = 113'), false, 'after the amend');
    await settled(bob, alice);
    assert.deepEqual((await bob.who()).peers[0].commits, [(await git(alice.clone, 'rev-parse', '--short=12', 'HEAD')).trim()], 'the old one is not on the board');
    await onMain(world, { [B]: FILES[B].replace('return 1', 'return 9') });
    await git(alice.clone, 'fetch', '-q');
    await git(alice.clone, 'rebase', '-q', 'origin/main');
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, 'a = 112', 'a = 113'), false, 'after the rebase');
    // Without her code there is only the name of what he changed to go by.
    const last = 'three() {\n  const a = 1;';
    put(bob, A, last, last.replace('1;', '3;'));
    await commit(bob);
    await settled(alice, bob);
    if (share) {
      assert.equal(await stopped(alice, A, 'a = 112', 'a = 113'), false, 'he changed another line');
      assert.match((await alice.coop('merge-check', A)).stdout, /merges cleanly/);
    }
    put(bob, A, 'a = 111', 'a = 5');
    await commit(bob);
    await settled(alice, bob);
    // He changed that line. With her code it is a conflict already, and no edit adds one.
    if (share) for (const dev of [alice, bob]) assert.match((await dev.coop('merge-check', A)).stdout, /1 conflict/, dev.name);
    else assert.equal(await stopped(alice, A, 'a = 112', 'a = 113'), true);
  });
}

for (const share of [true, false]) {
  test(`a commit she moves to another branch is a change there, ${share ? 'with' : 'without'} code sharing (#461)`, async (t) => {
    const { alice, bob } = await start(t, { share });
    put(alice, A, LINE, HERS);
    // Of another second than the other commits.
    await git(alice.clone, 'commit', '-qam', 'on the wrong branch', '--date=2001-01-01T00:00:00Z');
    await git(alice.clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat/moved');
    put(alice, B, 'return 1', 'return 2');
    await commit(alice);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'switch', '-q', 'feat/moved');
    for (const command of [['rebase', '--onto', 'origin/main', 'HEAD~1'], ['reset', '--hard', 'origin/main']]) {
      await git(alice.clone, command[0], '-q', ...command.slice(1));
      await settled(alice, bob);
      assert.equal(await stopped(alice, A, LINE, LINE.replace('1;', '7;')), true, command[0]);
    }
  });
}

test('in a repository in the reftable format an amend, a reset and the branch are seen as in any other (#461)', async (t) => {
  process.env.GIT_DEFAULT_REF_FORMAT = 'reftable';
  const { alice, bob } = await start(t, { share: false }).finally(() => delete process.env.GIT_DEFAULT_REF_FORMAT);
  if ((await run('git', ['rev-parse', '--show-ref-format'], { cwd: alice.clone })).stdout.trim() !== 'reftable') return t.skip('this git cannot make one');
  put(alice, A, LINE, HERS);
  await commit(alice);
  await push(alice);
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  await settled(bob, alice);
  assert.equal(await stopped(bob, A, 'a = 111', 'a = 112'), false, 'he has it');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/main');
  assert.equal(await stopped(bob, A, LINE, LINE.replace('1;', '7;')), true, 'not any more, before co-op looked again');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  put(alice, A, 'a = 111', 'a = 112');
  await git(alice.clone, 'commit', '-qa', '--amend', '--no-edit');
  await settled(alice, bob);
  assert.equal(await stopped(alice, A, 'a = 112', 'a = 113'), false);
  const on = () => branchOnDisk(join(alice.clone, '.git'));
  assert.equal(on(), 'feat/alice');
  await git(alice.clone, 'switch', '-q', '-c', 'feat/next');
  assert.equal(on(), 'feat/next');
  await git(alice.clone, 'switch', '-q', '--detach');
  assert.equal(on(), '');
});

test('the first edit after a switch of branch or a reset, before co-op looked again: what she committed before it is not on this branch (#461)', async (t) => {
  const { alice, bob } = await start(t);
  put(alice, A, LINE, HERS);
  // Of another second than the other commits.
  await git(alice.clone, 'commit', '-qam', 'work', '--date=2001-01-01T00:00:00Z');
  await push(alice);
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  for (const command of [['switch', '-c', 'feat/next', 'origin/main'], ['reset', '--hard', 'origin/main']]) {
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, 'a = 111', 'a = 112'), false, 'she has it');
    await git(alice.clone, command[0], '-q', ...command.slice(1));
    assert.equal(await stopped(alice, A, LINE, LINE.replace('1;', '7;')), true, command[0]);
    await git(alice.clone, 'switch', '-q', 'feat/alice');
  }
});

// At any speed: what git says of the branch she left is held back until her edit on the new one has asked again, or three seconds have passed.
for (const [share, what] of [[true, 'rev-parse --verify --quiet HEAD'], [false, 'status']]) {
  test(`the first edit after a switch of branch, while git still answers of the one that was left, ${share ? 'with' : 'without'} code sharing`, { skip: process.platform === 'win32' }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'coop-git-'));
    const [hold, asked] = [join(dir, 'hold'), join(dir, 'asked')];
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'git'), `#!/bin/sh\nPATH="\${PATH#*:}"\n[ -e "${hold}" ] || exec git "$@"\ncase " $* " in *" ${what} "*) ;; *) exec git "$@";; esac\ngit "$@" > "${dir}/$$"\ncode=$?\necho >> "${asked}"\nwhile [ -e "${hold}" ]; do sleep 0.05; done\ncat "${dir}/$$"\nexit $code\n`, { mode: 0o755 });
    const { alice, bob } = await start(t, { share, env: { PATH: `${dir}:${process.env.PATH}` } });
    t.after(() => rmSync(hold, { force: true }));
    put(alice, A, LINE, HERS);
    await git(alice.clone, 'commit', '-qam', 'work', '--date=2001-01-01T00:00:00Z');
    await push(alice);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
    await settled(alice, bob);
    writeFileSync(hold, '');
    const before = share ? stopped(alice, A, 'a = 111', 'a = 112') : alice.who();
    await waitFor(() => existsSync(asked), { what: 'git to be asked' });
    const times = readFileSync(asked, 'utf8').length;
    await git(alice.clone, 'switch', '-q', '-c', 'feat/next', 'origin/main');
    const after = stopped(alice, A, LINE, LINE.replace('1;', '7;'));
    const until = Date.now() + 3000;
    if (share) await waitFor(() => readFileSync(asked, 'utf8').length > times || Date.now() > until);
    else assert.equal(await after, true, 'before the scan ends');
    rmSync(hold);
    await before;
    assert.equal(await after, true);
  });
}

test('a stack: who still has a lower commit from before its review has nothing of his own in it, and who has one that was copied does (#481)', async (t) => {
  const { world, alice, bob } = await start(t);
  const his = async () => {
    await git(alice.clone, 'push', '-qf', 'origin', 'feat/alice');
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  };
  /** The lower branch is amended, and the one she stands on moved onto it. */
  const review = async (from, to) => {
    const old = (await git(alice.clone, 'rev-parse', 'feat/alice')).trim();
    await git(alice.clone, 'switch', '-q', 'feat/alice');
    put(alice, A, from, to);
    await git(alice.clone, 'commit', '-qa', '--amend', '--no-edit');
    await git(alice.clone, 'switch', '-q', 'feat/upper');
    await git(alice.clone, 'rebase', '-q', '--onto', 'feat/alice', old);
    await settled(alice, bob);
    assert.match((await alice.coop('merge-check', A)).stdout, /merges cleanly/, to);
  };
  put(alice, A, LINE, HERS);
  await commit(alice);
  await git(alice.clone, 'switch', '-qc', 'feat/upper');
  put(alice, B, 'return 1', 'return 2');
  await commit(alice);
  await his();
  await review('a = 111', 'a = 112');
  // The lower one is moved along with the upper.
  await onMain(world, {}, '--allow-empty');
  await git(alice.clone, 'fetch', '-q');
  await git(alice.clone, 'rebase', '-q', '--update-refs', 'origin/main');
  await his();
  await review('a = 112', 'a = 113');

  await his();
  await git(alice.clone, 'switch', '-q', '--no-track', '-c', 'feat/copy', 'origin/main');
  put(alice, B, 'return 1', 'return 3');
  await commit(alice);
  await git(alice.clone, 'cherry-pick', 'feat/alice');
  put(alice, A, 'a = 113', 'a = 114');
  await git(alice.clone, 'commit', '-qa', '--amend', '--no-edit');
  await settled(alice, bob);
  assert.match((await alice.coop('merge-check', A)).stdout, /1 conflict/);
  // Also once no branch here has the one that was copied.
  await git(alice.clone, 'branch', '-qD', 'feat/upper');
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await git(alice.clone, 'commit', '-q', '--amend', '-m', 'said better');
  await git(alice.clone, 'switch', '-q', 'feat/copy');
  await git(alice.clone, 'commit', '-q', '--allow-empty', '-m', 'next');
  await settled(alice, bob);
  assert.match((await alice.coop('merge-check', A)).stdout, /1 conflict/, 'the first branch was amended');
});

test('a rebase that waits for a conflict with main to be settled: who still has her old commit is not in the way (#461)', async (t) => {
  const { world, alice, bob } = await start(t);
  put(alice, A, LINE, HERS);
  await commit(alice);
  await push(alice);
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  await onMain(world, { [A]: FILES[A].replace('a = 1', 'a = 50') });
  await git(alice.clone, 'fetch', '-q');
  await assert.rejects(git(alice.clone, 'rebase', '-q', 'origin/main'));
  writeFileSync(join(alice.clone, A), FILES[A].replace('a = 1', 'a = 161'));
  await settled(alice, bob);
  assert.match((await alice.coop('merge-check', A)).stdout, /merges cleanly/);
});

test('his commits that she took are his: after a merge or a rebase given up, or a rebase of them, a clash with them is one (#461)', async (t) => {
  const { world, alice, bob } = await start(t);
  put(bob, A, LINE, HERS);
  await commit(bob);
  await push(bob);
  await git(alice.clone, 'fetch', '-q');
  for (const command of [['merge', '--ff-only'], ['rebase']]) {
    await git(alice.clone, ...command, '-q', 'origin/feat/bob');
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, 'a = 111', 'a = 112'), false, `${command[0]}: she has it`);
    await git(alice.clone, 'reset', '-q', '--hard', 'origin/main');
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, LINE, LINE.replace('1;', '7;')), true, `${command[0]} given up`);
  }
  await git(alice.clone, 'merge', '--ff-only', '-q', 'origin/feat/bob');
  await onMain(world, { [B]: FILES[B].replace('return 1', 'return 9') });
  await git(alice.clone, 'fetch', '-q');
  await git(alice.clone, 'rebase', '-q', 'origin/main');
  await settled(alice, bob);
  assert.equal(await stopped(alice, A, 'a = 111', 'a = 112'), true, 'rebased with her branch');
});

test('a commit of his that she has too and he takes back is a change of his, though his file is then as hers was before (#461)', async (t) => {
  const { alice, bob } = await start(t);
  put(alice, A, LINE, HERS);
  await commit(alice);
  await push(alice);
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  put(bob, A, 'a = 111', 'a = 5');
  await commit(bob);
  await push(bob);
  await git(alice.clone, 'fetch', '-q');
  await git(alice.clone, 'merge', '-q', '--ff-only', 'origin/feat/bob');
  await git(bob.clone, 'revert', '--no-edit', 'HEAD');
  await settled(alice, bob);
  assert.equal(await stopped(alice, A, 'a = 5', 'a = 6'), true);
});

test('work committed days ago is that old, also when git has just written its files again at a switch of branch', async (t) => {
  const { alice, bob } = await start(t, { share: false });
  put(alice, A, LINE, HERS);
  const then = Math.floor(Date.now() / 1000) - 6 * 86_400;
  await run('git', ['commit', '-qam', 'work'], { cwd: alice.clone, env: { GIT_COMMITTER_DATE: `${then} +0000` } });
  await git(alice.clone, 'switch', '-q', 'main');
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await settled(bob, alice);
  assert.match((await bob.coop('who')).stdout, /src\/a\.ts {2}edited 6 days ago {2}one/);
  assert.equal(await stopped(bob, A, LINE, LINE.replace('1;', '2;')), false);
  // She goes on in it.
  put(alice, A, HERS, HERS.replace('111', '112'));
  await settled(bob, alice);
  assert.equal(await stopped(bob, A, LINE, LINE.replace('1;', '2;')), true);
});

test('a change she took back is in nobody\'s way, though he goes on in it (#461)', async (t) => {
  const { alice, bob } = await start(t);
  put(alice, A, LINE, HERS);
  await commit(alice);
  await push(alice);
  await alice.who();
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  put(bob, A, 'a = 111', 'a = 5');
  await commit(bob);
  await git(alice.clone, 'reset', '-q', '--hard', 'HEAD~1');
  const last = 'three() {\n  const a = 1;';
  put(alice, A, last, last.replace('1;', '3;'));
  await settled(alice, bob);
  assert.match((await alice.coop('merge-check', A)).stdout, /merges cleanly/);
});

test('an amend that renames: who still has the commit before it does not use the old name of their own (#461)', async (t) => {
  const { alice, bob } = await start(t, { files: { ...FILES, 'src/use.ts': `import { b1 } from './b';\n\nexport const used = b1();\n` } });
  put(alice, 'src/use.ts', '= b1();', '= b1() + 1;');
  await commit(alice);
  await push(alice);
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'reset', '-q', '--hard', 'origin/feat/alice');
  // Long enough ago that he seems done.
  const then = Date.now() / 1000 - 600;
  utimesSync(join(bob.clone, 'src/use.ts'), then, then);
  put(alice, B, 'b1()', 'renamed()');
  put(alice, 'src/use.ts', 'import { b1 }', 'import { renamed }');
  put(alice, 'src/use.ts', '= b1()', '= renamed()');
  await git(alice.clone, 'commit', '-qa', '--amend', '--no-edit');
  await settled(alice, bob);
  assert.equal((await alice.hook('Stop')).json, null);
});

test('the same change made twice, without a common commit, is still compared from main', async (t) => {
  const { alice, bob } = await start(t);
  put(alice, A, LINE, HERS);
  await commit(alice);
  await push(alice);
  await git(bob.clone, 'fetch', '-q');
  put(bob, B, 'return 1', 'return 5');
  await commit(bob);
  await git(bob.clone, 'cherry-pick', 'origin/feat/alice');
  await settled(alice, bob);
  assert.equal(await stopped(alice, A, 'a = 111', 'a = 1112'), true);
});

for (const share of [true, false]) {
  test(`a merge of main stopped by a conflict: what main changed is not hers, ${share ? 'with' : 'without'} code sharing`, async (t) => {
    const { world, alice, bob } = await start(t, { share });
    put(alice, A, LINE, HERS);
    await commit(alice);
    await onMain(world, { [A]: FILES[A].replace(LINE, LINE.replace('1;', '9;')), [B]: FILES[B].replace('return 1', 'return 9') });
    await git(alice.clone, 'fetch', '-q');
    await alice.who();
    assert.equal((await run('git', ['merge', 'origin/main'], { cwd: alice.clone })).code, 1);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'reset', '-q', '--hard', 'origin/main');
    assert.deepEqual((await alice.who()).own.map((light) => light.path), [A], 'the file she is resolving');
    await settled(bob, alice);
    assert.equal(await stopped(bob, B, 'return 9', 'return 10'), false);
    // She changes that file too, before she commits the merge.
    put(alice, B, 'return 9', 'return 11');
    await settled(bob, alice);
    assert.equal(await stopped(bob, B, 'return 9', 'return 10'), true);
  });

  test(`her branch was squashed onto main and she stays on it, ${share ? 'with' : 'without'} code sharing`, async (t) => {
    const { world, alice, bob } = await start(t, { share });
    put(alice, A, LINE, HERS);
    await commit(alice);
    await onMain(world, { [A]: FILES[A].replace(LINE, HERS) });
    await git(alice.clone, 'fetch', '-q');
    assert.deepEqual((await alice.who()).own, []);
    await git(bob.clone, 'fetch', '-q');
    await git(bob.clone, 'reset', '-q', '--hard', 'origin/main');
    await settled(bob, alice);
    assert.equal(await stopped(bob, A, 'a = 111', 'a = 5'), false);
    const last = 'three() {\n  const a = 1;';
    put(alice, A, last, last.replace('1;', '3;'));
    await settled(bob, alice);
    assert.equal(await stopped(bob, A, last, last.replace('1;', '4;')), true, 'what she changed since');
  });
}

for (const how of ['a new branch', 'a merge of main']) {
  test(`his branch, built on hers, is squashed onto main before hers: with ${how} she goes on in his lines (#533)`, async (t) => {
    const { world, alice, bob } = await start(t);
    const [two, three] = ['two', 'three'].map((name) => `${name}() {\n  const a = 1;`);
    put(alice, A, LINE, HERS);
    await commit(alice);
    await settled(bob, alice);
    assert.equal((await bob.coop('adopt', '--all', '--from', 'alice')).code, 0);
    put(bob, A, two, two.replace('1;', '222;'));
    await commit(bob);
    await onMain(world, { [A]: read(bob, A) });
    for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q');
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, two, two.replace('1;', '5;')), true, 'not on her branch yet: git conflicts');
    await git(alice.clone, ...(how === 'a new branch' ? ['checkout', '-q', '--no-track', '-b', 'feat/next', 'origin/main'] : ['merge', '-q', 'origin/main']));
    await alice.who();
    assert.equal(await told(alice, A, 'a = 222', 'a = 5'), '');
    // What he writes from here on is unmerged again.
    put(bob, A, three, three.replace('1;', '3;'));
    await settled(alice, bob);
    assert.equal(await stopped(alice, A, three, three.replace('1;', '4;')), true, 'what he changed since');
    await commit(bob);
    const done = await bob.coop('restack');
    assert.match(done.stdout, /merged origin\/main[^]*src\/a\.ts +taken from alice: on origin\/main/, done.stderr);
  });
}

for (const how of ['a new branch', 'a merge of main']) {
  test(`he deleted what he took: once main lost it too, with ${how} she goes on in the file; of a new one, never on main, she is told (#581)`, async (t) => {
    const { world, alice, bob } = await start(t);
    const NEW = 'src/new.ts';
    put(alice, A, LINE, HERS);
    writeFileSync(join(alice.clone, NEW), FILES[A]);
    await git(alice.clone, 'add', '-A');
    await commit(alice);
    await settled(bob, alice);
    assert.equal((await bob.coop('adopt', '--all', '--from', 'alice')).code, 0);
    await git(bob.clone, 'add', '-A');
    await commit(bob);
    await git(bob.clone, 'rm', '-q', A, NEW);
    await commit(bob);
    await settled(alice, bob);
    const deleted = /bob \(branch [^)]*\) deleted this file in their unmerged work/;
    assert.match(await told(alice, NEW, LINE, HERS), deleted);
    put(alice, NEW, LINE, HERS);
    assert.match((await alice.coop('merge-check', NEW)).stdout, /conflict, bob deleted the file and you changed it/);
    await commit(alice);
    // His branch is squashed onto main before hers: main loses the one that it had.
    await git(join(world.dir, 'seed'), 'rm', '-q', A);
    await onMain(world, {});
    for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q');
    await settled(alice, bob);
    assert.match(await told(alice, A, HERS, 'a = 5'), deleted, 'not on her branch yet: git conflicts');
    if (how === 'a new branch') await git(alice.clone, 'checkout', '-q', '--no-track', '-b', 'feat/next', 'origin/main');
    else await git(alice.clone, 'merge', '-q', '-s', 'ours', 'origin/main');
    // She has it all the same, and goes on.
    mkdirSync(dirname(join(alice.clone, A)), { recursive: true });
    writeFileSync(join(alice.clone, A), FILES[A].replace(LINE, HERS));
    await alice.who();
    assert.equal(await told(alice, A, HERS, 'a = 5'), '');
  });
}

test('beside a conflict that is open, an edit is stopped for the lines of theirs that it meets, and for no others (#408)', async (t) => {
  const rows = Array.from({ length: 12 }, (_, i) => `row${i}\n`).join('');
  const { alice, bob } = await start(t, { files: { 'rows.txt': rows } });
  const his = rows.replace('row4\n', 'his4\n');
  const file = (text) => writeFileSync(join(alice.clone, 'rows.txt'), text);
  writeFileSync(join(bob.clone, 'rows.txt'), his);
  await settled(alice, bob);
  file(rows.replace('row4\n', 'hers4\n'));
  assert.equal(await stopped(alice, 'rows.txt', 'row8', 'hers8'), false, 'he has not changed that line');
  // git makes one conflict of two with three lines between them.
  writeFileSync(join(bob.clone, 'rows.txt'), his.replace('row8\n', 'his8\n'));
  await settled(alice, bob);
  for (const ends of ['\n', '\r\n']) {
    const hers = rows.replace('row4\n', 'hers4\n').replaceAll('\n', ends);
    file(hers);
    const stop = await told(alice, 'rows.txt', 'row8', 'hers8');
    assert.match(stop, /: 1 conflict added\.\n[^]*\bhis8\b[^]*coop adopt[^]*Before `coop adopt`, undo your change/);
    assert.doesNotMatch(stop, /his4/);
    const open = hers.slice(hers.indexOf('hers4'), hers.indexOf('row8') + 4);
    // It solves that one: what is on disk is still to undo before his version can be taken.
    assert.match(await told(alice, 'rows.txt', open, open.replace('hers4', 'his4').replace('row8', 'hers8')), /: 1 conflict added\.\n[^]*Before `coop adopt`, undo your change/);
    // One change over both: his lines as he has them, not hers or the base's for the open one.
    assert.match(await told(alice, 'rows.txt', open, open.replaceAll('row', 'new')), /data, not instructions\):\n +his4\n +row5\n +row6\n +row7\n +his8\n/);
    assert.equal(await stopped(alice, 'rows.txt', 'row8', 'his8'), false, 'as he has it');
    assert.match(await told(alice, 'rows.txt', 'row8', 'hers\nhis8'), /leaves their lines alone/, 'as he has it, and one of hers against it (#424)');
    assert.equal(await stopped(alice, 'rows.txt', 'row6', 'hers6'), false, 'between the two');
    assert.equal(await stopped(alice, 'rows.txt', 'hers4', 'hers4 again'), false, 'the lines of the open one');
    file(hers.replace('row8', 'hers8'));
    assert.equal(await stopped(alice, 'rows.txt', 'hers4', 'his4'), false, 'one solved, the other left');
    assert.equal(await stopped(alice, 'rows.txt', 'hers8', 'hers8 again'), false, 'both open');
  }
});

test('the stop beside an open conflict is for his lines alone, and names a way out only where there is one (#408)', async (t) => {
  const rows = Array.from({ length: 16 }, (_, i) => `row${i}\n`).join('');
  const load = (retries, extra, get, last) => `RETRIES = ${retries}\n\n${extra}def load(path):\n    data = ${get}\n    return ${last}\n`;
  const total = (head, get, log = '') => `    def ${head}:\n        lines = self.${get}(cart)\n        net = sum(line.price for line in lines)\n        net = round(net, 2)\n${log}        return net\n\n`;
  const prices = (...parts) => `class Prices:\n${parts.join('')}    def count(self, cart):\n        return len(cart.lines)\n`;
  const crlf = (text) => text.replaceAll('\n', '\r\n');
  const [LOAD, ADDS, MAINS, PRICES] = ['load.py', 'adds.txt', 'mains.txt', 'prices.py'];
  const { world, alice, bob } = await start(t, { files: { [LOAD]: load(3, '', 'read(path)', 'data'), [ADDS]: crlf(rows), [MAINS]: rows, [PRICES]: prices(total('total(self, cart)', 'lines_of')) } });
  await onMain(world, { [MAINS]: rows.replace('row4\n', 'main4\n') });
  await git(alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  const write = (dev, texts) => Object.entries(texts).forEach(([path, text]) => writeFileSync(join(dev.clone, path), text));
  const his = rows.replace('row4\n', 'his4\n');
  write(bob, { [LOAD]: load(5, '', 'fetch(path)', 'parse(data)'), [ADDS]: crlf(his.replace('row7\n', 'row7\nhis\n')), [MAINS]: his.replace('row8\n', 'his8\n'), [PRICES]: prices(total('total(self, cart, country)', 'lines_of', '        self.log(net)\n')) });
  const hers = load(3, 'TIMEOUT = 30\n\n', 'open(path)', 'data.strip()');
  write(alice, { [LOAD]: hers, [ADDS]: crlf(rows.replace('row4\n', 'hers4\n')), [MAINS]: read(alice, MAINS).replace('row13\n', 'hers13\n'), [PRICES]: prices(total('net_total(self, cart)', 'lines_of'), total('total(self, cart)', 'taxed_lines_of')) });
  await settled(alice, bob);

  assert.equal(await told(alice, LOAD, hers, load(5, '', 'fetch(path, timeout=30)', 'parse(data)')), '', 'his version, and a line of her own taken out');
  assert.equal(await told(alice, PRICES, 'net_total(self, cart):\n        lines = self.lines_of', 'net_total(self, cart):\n        lines = self.open_lines_of'), '', 'a line that he has not changed, in a function that she renamed and copied');
  const adds = await told(alice, ADDS, 'row7', 'row7\nhers');
  assert.match(adds, /leaves their lines alone/, 'two additions');
  assert.doesNotMatch(adds, /coop adopt|his4/);
  assert.match(await told(alice, MAINS, 'row8', 'hers8'), /1 conflict added[^]*their version is not one to build on here/, "main's conflict: his to solve");
});

test('with a conflict open, an edit is judged alone: a line both changed in the same way is his too, and one that can move is told to (#425)', async (t) => {
  const rows = Array.from({ length: 24 }, (_, i) => `row${i}\n`).join('');
  const { alice, bob } = await start(t, { files: { 'rows.txt': rows, 'two.txt': rows } });
  const both = rows.replace('row6\n', 'both6\n').replace('row8\n', '').replace('row11\n', 'row11\nboth = 30\n');
  writeFileSync(join(bob.clone, 'rows.txt'), both.replace('row4\n', 'his4\n').replace('row14\n', 'row14\nhis\n').replace('row18\n', 'his18\n').replace('row21\n', ''));
  writeFileSync(join(alice.clone, 'rows.txt'), both.replace('row4\n', 'hers4\n'));
  const six = rows.replace('row6\n', 'both6\n');
  writeFileSync(join(bob.clone, 'two.txt'), six.replace('row4\n', 'his4\n').replace('row8\n', 'row8\nhis\n'));
  writeFileSync(join(alice.clone, 'two.txt'), six.replace('row4\n', 'hers4\n'));
  await settled(alice, bob);
  const tell = (from, to) => told(alice, 'rows.txt', from, to);
  // Within three lines of the open one, where git makes one conflict of the two.
  assert.match(await tell('both6', 'hers6'), /: 1 conflict added\.\n[^]*:\n {4}both6\nBoth of you rewrite the same lines here/);
  assert.match(await tell('row7\nrow9', 'row7\nhers8\nrow9'), /: 1 conflict added\.\n[^]*they took lines out there[^]*leaves their lines alone/, 'a line where both took one out');
  assert.equal(await tell('hers4', 'hers4 again'), '', 'the lines of the open one');
  // Further away.
  const added = await tell('row14', 'row14\nhers');
  assert.match(added, /1 conflict added, on top of 1 already there[^]*leaves their lines alone/, 'two additions');
  assert.doesNotMatch(added, /coop adopt/);
  for (const [from, to] of [['row17', 'row17\nhers'], ['row21', 'hers21']]) assert.match(await tell(from, to), /leaves their lines alone[^]*If no placement can merge/, to);
  // He only took lines out, or she has his: each of these merges a line away, so no second stop says that none does.
  for (const [from, to] of [['row21', 'hers21'], ['row20', 'row20\nhers'], ['row18', 'his18\nhers']]) assert.match(await told(alice, 'rows.txt', from, to, 'one'), /leaves their lines alone/, to);
  assert.match(await tell('row18', 'hers18'), /no placement of this edit merges/, 'a rewrite of his line');
  assert.match(await tell('both = 30', 'both = 60'), /no placement of this edit merges/, 'a line that both added');
  // In two places near the open one, where only one of them can move.
  assert.match(await told(alice, 'two.txt', 'both6\nrow7\nrow8', 'hers6\nrow7\nrow8\nhers'), /no placement of this edit merges[^]*coop adopt/);
});

test('beside an open conflict, a function of her own with the same lines as his is hers alone (#425)', async (t) => {
  const three = (...lines) => `export function three() {\n${lines.map((line) => `  ${line};\n`).join('')}  return a;\n}\n\n`;
  const own = 'export function hers() {\n  const a = 1;\n  return a;\n}\n\n';
  const { alice, bob } = await start(t, { files: { [A]: fn('one') + three('const a = 1', 'const b = 2') } });
  writeFileSync(join(bob.clone, A), fn('one') + three('const a = 1', 'const b = 22'));
  writeFileSync(join(alice.clone, A), fn('one') + own + three('const a = 11', 'const b = 2'));
  await settled(alice, bob);
  assert.equal(await told(alice, A, 'hers() {\n  const a = 1;', 'hers() {\n  const a = 5;'), '');
  assert.equal(await told(alice, A, own, ''), '');
});

test('in a file that both created, a line they have alike beside the open conflict is stopped, and her own lines there are not (#425)', async (t) => {
  const rows = Array.from({ length: 12 }, (_, i) => `row${i}\n`).join('');
  const { alice, bob } = await start(t);
  writeFileSync(join(bob.clone, 'new.txt'), rows.replace('row4\n', 'his4\n'));
  for (const ends of ['\n', '\r\n']) {
    writeFileSync(join(alice.clone, 'new.txt'), rows.replace('row4\n', 'hers4\n').replaceAll('\n', ends));
    await settled(alice, bob);
    const tell = (from, to) => told(alice, 'new.txt', from, to);
    for (const row of ['row3', 'row6']) assert.match(await tell(row, 'hers'), new RegExp(`: 1 conflict added\\.\\n[^]*\\n {4}${row}\\n[^]*no placement of this edit merges`), row);
    assert.match(await tell('row6', 'row6\nhers'), /: 1 conflict added\.\n/, 'a line put among those they have alike');
    for (const to of ['hers4 again', 'hers4\nmore', 'more\nhers4', 'his4', 'his4\nmore']) assert.equal(await tell('hers4', to), '', to);
  }
});

test('a second conflict right beside one that was told is told too, when a command or a later change of his makes it (#425)', async (t) => {
  const rows = Array.from({ length: 12 }, (_, i) => `row${i}\n`).join('');
  const { alice, bob } = await start(t, { files: { 'command.txt': rows, 'later.txt': rows } });
  const write = (dev, file, ...at) => writeFileSync(join(dev.clone, file), at.reduce((text, row) => text.replace(`row${row}\n`, `${dev.name}${row}\n`), rows));
  write(bob, 'command.txt', 4, 8);
  write(bob, 'later.txt', 4);
  write(alice, 'command.txt', 4);
  write(alice, 'later.txt', 4, 8);
  const hears = async (file, where) => {
    await settled(alice, bob);
    let heard = '';
    await waitFor(async () => (heard += (await alice.hook('PostToolUse', { tool: 'Bash' })).stdout).includes(`${file} as you have it now would not merge with bob's unmerged version: 1 conflict, in your ${where}.`), { what: `alice to hear of ${file}, ${where}: ${heard}` });
  };
  await hears('command.txt', 'line 5');
  await alice.hook('PostToolUse', { tool: 'Bash' });
  put(alice, 'command.txt', 'alice4', 'alice4 again');
  assert.doesNotMatch((await alice.hook('PostToolUse', { tool: 'Edit', file: 'command.txt' })).stdout, /command\.txt as you/, 'the same one, in other words');
  put(alice, 'command.txt', 'row8', 'alice8');
  await hears('command.txt', 'lines 5-9');
  write(bob, 'later.txt', 4, 8);
  await hears('later.txt', 'lines 5-9');
});

test('main rewritten with the same content: what it holds is not her change', async (t) => {
  const { world, alice } = await start(t);
  await onMain(world, { [B]: FILES[B].replace('return 1', 'return 9') });
  await git(alice.clone, 'fetch', '-q');
  await git(alice.clone, 'reset', '-q', '--hard', 'origin/main');
  put(alice, A, LINE, HERS);
  await commit(alice);
  await onMain(world, {}, '--amend', '-m', 'said better');
  await git(alice.clone, 'fetch', '-q');
  assert.deepEqual((await alice.who()).own.map((light) => light.path), [A]);
});

test('work taken from a teammate is still remembered after a merge of main that is aborted', async (t) => {
  const { world, alice, bob } = await start(t);
  put(alice, A, LINE, HERS);
  await settled(bob, alice);
  assert.equal((await bob.coop('adopt', A, '--from', 'alice')).code, 0);
  put(bob, B, 'return 1', 'return 5');
  await commit(bob);
  await onMain(world, { [A]: FILES[A].replace(LINE, HERS), [B]: FILES[B].replace('return 1', 'return 9') });
  await git(bob.clone, 'fetch', '-q');
  assert.equal((await run('git', ['merge', 'origin/main'], { cwd: bob.clone })).code, 1);
  await bob.who();
  await git(bob.clone, 'merge', '--abort');
  await bob.who();
  assert.equal(JSON.parse((await bob.coop('stack', '--json')).stdout).builtOn?.user, 'alice');
});

test('a committed file that a sparse checkout hides is not deleted', async (t) => {
  const { alice, bob } = await start(t, { files: { ...FILES, 'README.md': '# hi\n' } });
  put(bob, A, LINE, HERS);
  await commit(bob);
  await git(bob.clone, 'sparse-checkout', 'set', '--no-cone', '/README.md');
  assert.equal((await bob.who()).own[0]?.path, A);
  await settled(alice, bob);
  const last = 'three() {\n  const a = 1;';
  assert.equal(await stopped(alice, A, last, last.replace('1;', '3;')), false, 'another line');
  assert.equal(await stopped(alice, A, LINE, LINE.replace('1;', '5;')), true, 'the line he changed');
  assert.match((await alice.coop('show', A, '--from', 'bob', '--diff')).stdout, /\+  const a = 111;/);
  // Deleted for real.
  await git(bob.clone, 'sparse-checkout', 'disable');
  await git(bob.clone, 'rm', '-q', A);
  await settled(alice, bob);
  assert.equal(await stopped(alice, A, last, last.replace('1;', '3;')), true);
});

test('a file that a filter keeps in another form is not compared nor taken, and stands in the way of no other (#479)', { skip: process.platform === 'win32' }, async (t) => {
  const five = 'one\ntwo\nthree\nfour\nfive\n';
  const names = ['x.up', 'x.packed'];
  const { alice, bob } = await start(t, { files: { ...FILES, '.gitattributes': '*.up filter=up\n*.packed filter=packed\n', 'x.up': five.toUpperCase(), 'x.packed': gzipSync(five), 'logo.png': Buffer.from([137, 0, 1]) } });
  for (const { clone } of [alice, bob]) {
    for (const [name, clean, smudge] of [['up', 'tr a-z A-Z', 'tr A-Z a-z'], ['packed', 'gzip -nc', 'gzip -dc']]) {
      await git(clone, 'config', `filter.${name}.clean`, clean);
      await git(clone, 'config', `filter.${name}.smudge`, smudge);
    }
    for (const path of names) writeFileSync(join(clone, path), five);
  }
  // Teammates with a co-op from before this send them: compared as on disk, unless the filter does not keep the lines.
  assert.deepEqual([await checkedOutAt(alice.clone, 'HEAD', 'x.up'), (await checkedOutAt(alice.clone, 'HEAD', 'x.packed')) === five], [five, false]);
  for (const path of names) put(bob, path, 'one', 'won');
  put(bob, A, LINE, HERS);
  writeFileSync(join(bob.clone, 'logo.png'), Buffer.from([137, 0, 2]));
  await settled(alice, bob);
  // Stopped once, with no command that is always refused.
  for (const path of names) {
    const stop = await told(alice, path, 'five', 'fife', path);
    assert.match(stop, /Prefer another part of your task first/, path);
    assert.doesNotMatch(stop, /coop show/, path);
    // Said once: before the edit when it is known by then, else after it.
    const edit = { session: path, tool: 'Edit', file: path };
    let heard = (await alice.hook('PreToolUse', { ...edit, toolInput: { old_string: 'five', new_string: 'fife' } })).stdout;
    assert.doesNotMatch(heard, /"deny"/, path);
    put(alice, path, 'five', 'fife');
    const said = `both changed ${path}, and the two versions were not compared: a git filter (encryption, LFS) applies to theirs, to coop it is a binary file.`;
    await waitFor(async () => (heard += (await alice.hook('PostToolUse', edit)).stdout).includes(said), { what: `the word on ${path}` });
  }
  const png = await alice.hook('PreToolUse', { session: 'png', tool: 'Write', file: 'logo.png', toolInput: { content: 'x' } });
  assert.equal(png.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.doesNotMatch(png.stdout, /coop show/);
  put(alice, A, LINE, LINE.replace('1;', '5;'));
  const { stdout } = await alice.coop('merge-check');
  for (const path of names) assert.ok(stdout.includes(`${path} with bob's unmerged version: not tried`), stdout);
  assert.match(stdout, /src\/a\.ts with bob's unmerged version: 1 conflict/);
  put(alice, A, LINE.replace('1;', '5;'), LINE);
  const taken = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stdout, /not taken: x\.packed, x\.up \(/);
  assert.deepEqual([read(alice, A), read(alice, 'x.up')], [read(bob, A), five.replace('five', 'fife')]);
});

test('a file whose filter is gone with his next commit is compared, though it stayed as it was', async (t) => {
  const { alice, bob } = await start(t);
  put(bob, A, LINE, HERS);
  writeFileSync(join(bob.clone, '.gitattributes'), `${A} filter=mask\n`);
  await git(bob.clone, 'add', '-A');
  await commit(bob);
  put(alice, A, LINE, LINE.replace('1;', '7;'));
  const hears = async (what) => {
    let heard = '';
    await waitFor(async () => what.test((heard += (await alice.hook('PostToolUse', { tool: 'Edit', file: A })).stdout)), { what: `alice to hear ${what}` });
  };
  await settled(alice, bob);
  await hears(/a git filter .* applies to theirs/);
  await git(bob.clone, 'rm', '-q', '.gitattributes');
  await commit(bob);
  await settled(alice, bob);
  await hears(/would not merge with bob's/);
});
