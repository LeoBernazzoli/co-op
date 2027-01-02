// Teams that do not merge straight into main and leave it there: a release branch, develop beside main, a pull request taken back.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { baseCommit, mainRef } from '../packages/daemon/src/git.ts';
import { generateAgain, nameMain } from '../packages/daemon/src/policy.ts';
import { git, makeWorld, run, waitFor } from './helpers.mjs';
import { setup } from './three.mjs';

const [LIST, TITLE] = ['src/list.ts', 'src/title.ts'];
const START = `export const list = [\n${Array.from({ length: 20 }, (_, i) => `  row${i + 1},\n`).join('')}]\n`;
const FILES = { [LIST]: START, [TITLE]: "export const title = 'Shop'\n" };
const row = (n, text) => START.replace(`  row${n},`, `  ${text},`);

/** What `dev` is told when it is about to change a row. */
const edit = async (dev, n, text) => (await dev.hook('PreToolUse', { tool: 'Edit', file: LIST, toolInput: { old_string: `  row${n},\n`, new_string: `  ${text},\n` } })).json?.hookSpecificOutput;
/** Puts a commit on a branch of origin, made in the clone that stands for the forge. */
const put = async (seed, branch, files, from = branch) => {
  await git(seed, 'checkout', '-q', '-B', branch, from);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(seed, file), text);
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-qm', `on ${branch}`);
  await git(seed, 'push', '-q', 'origin', branch);
  return (await git(seed, 'rev-parse', 'HEAD')).trim();
};
/** The pull request of a branch, squashed onto `onto`. */
const squash = async (seed, dev, onto) => {
  const branch = (await git(dev.clone, 'branch', '--show-current')).trim();
  await git(dev.clone, 'push', '-q', '-f', 'origin', branch);
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'checkout', '-q', onto);
  await git(seed, 'merge', '-q', '--squash', `origin/${branch}`);
  await git(seed, 'commit', '-qm', `${dev.name} (squashed)`);
  await git(seed, 'push', '-q', 'origin', onto);
};
const begin = async (dev, branch, from) => {
  await git(dev.clone, 'fetch', '-q', 'origin');
  await git(dev.clone, 'checkout', '-q', '--no-track', '-b', branch, `origin/${from}`);
  await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git checkout' } });
};
/** Whether git merges the branch of `dev` into `onto`. */
const merges = async (dev, onto) => (await run('git', ['merge-tree', '--write-tree', `origin/${onto}`, 'HEAD'], { cwd: dev.clone })).code === 0;

test('a fix is measured from the release branch it started from, and other work from main', async (t) => {
  const world = await makeWorld(FILES, ['alice']);
  t.after(() => world.cleanup());
  const [seed, { alice }] = [join(world.dir, 'seed'), world.clones];
  for (const clone of [seed, alice]) for (const [key, value] of [['user.name', 'x'], ['user.email', 'x@example.invalid']]) await git(clone, 'config', key, value);
  const release = await put(seed, 'release/2.1', { 'version.ts': '2.1\n' }, 'main');
  const main = await put(seed, 'main', { 'version.ts': '2.2-dev\n' });
  const next = await put(seed, 'release/3.0', { 'three.ts': '3\n' }, 'release/2.1');
  const later = await put(seed, 'release/2.1', { 'later.ts': '2.1.1\n' });
  const from = async (branch, start) => {
    await git(alice, 'fetch', '-q', 'origin');
    await git(alice, 'checkout', '-q', '--no-track', '-B', branch, start);
    await git(alice, 'commit', '-q', '--allow-empty', '-m', branch);
  };
  const at = async (base, name, what) => assert.deepEqual([await baseCommit(alice), await mainRef(alice)], [base, `refs/remotes/origin/${name}`], what);

  await from('fix/old', release);
  await at(release, 'release/2.1', 'a fix');
  await from('fix/later', 'origin/release/2.1');
  await at(later, 'release/2.1', 'a fix, after another release was made from that one');
  await from('fix/next', 'origin/release/3.0');
  await at(next, 'release/3.0', 'a fix for the later release');

  await from('feat/x', 'origin/main');
  await at(main, 'main', 'a feature');
  await git(alice, 'push', '-q', 'origin', 'feat/x');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'checkout', '-q', 'release/2.1');
  await git(seed, 'merge', '-q', '--no-ff', '--no-edit', '-X', 'ours', 'origin/feat/x');
  await git(seed, 'push', '-q', 'origin', 'release/2.1');
  await git(alice, 'fetch', '-q', 'origin');
  await at(main, 'main', 'a feature that was merged into the release, and not into main');
  await from('forward', 'origin/main');
  await git(alice, 'merge', '-q', '--no-edit', '-X', 'ours', later);
  await at(await baseCommit(alice), 'main', 'the release merged forward');

  await from('release/2.2', 'origin/main');
  await git(alice, 'push', '-q', 'origin', 'release/2.2');
  await at(main, 'main', 'the preparation of a release, pushed');
});

test('a fix on a release branch takes no feature along, what only the release has is no conflict, and main gets the fix by cherry-pick', async (t) => {
  const { alice, bob, seed, write, adopt, commit } = await setup(t, ['alice', 'bob'], FILES);
  await put(seed, 'release/2.1', { [TITLE]: "export const title = 'Shop 2.1'\n" }, 'main');
  await put(seed, 'main', { 'version.ts': '2.2-dev\n' });
  await begin(bob, 'fix/row', 'release/2.1');
  // Her branch is older than both: where it started is on the release too.
  await git(alice.clone, 'fetch', '-q', 'origin');
  await write(alice, TITLE, "export const title = 'The shop'\n");
  await write(alice, LIST, row(3, 'feature'));
  const stop = await edit(bob, 3, 'fix');
  assert.equal(stop?.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /their version is not one to build on here/);
  assert.doesNotMatch(stop.permissionDecisionReason, /coop adopt/);
  const refused = await bob.coop('adopt', '--all', '--from', 'alice');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /did not start from release\/2\.1, which yours goes to, and would bring its work there: nothing was taken/);

  await write(alice, LIST, START);
  await write(bob, LIST, row(3, 'fix'));
  assert.deepEqual((await alice.who()).peers[0].lights.map((light) => light.path), [LIST], 'what only the release has is nobody’s change');
  assert.match((await alice.coop('merge-check')).stdout, /^(?![^]*conflict)/);
  await adopt(alice, '--all', '--from', 'bob');
  await write(alice, LIST, row(3, 'fix, more'));
  for (const dev of [alice, bob]) await commit(dev);
  await squash(seed, bob, 'release/2.1');
  await git(seed, 'checkout', '-q', 'main');
  await git(seed, 'cherry-pick', 'release/2.1');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  assert.equal(await merges(alice, 'main'), false);
  assert.match((await alice.coop('restack')).stdout, /merged origin\/main into your branch/);
  assert.equal(await merges(alice, 'main'), true);
  assert.equal(await git(alice.clone, 'show', `HEAD:${LIST}`), row(3, 'fix, more'));
});

test('beside a develop branch co-op names the branch the work goes to, and a hotfix on main is not built on a feature', async (t) => {
  const { alice, bob, seed, write, adopt, commit } = await setup(t, ['alice', 'bob'], FILES);
  await put(seed, 'develop', { [TITLE]: "export const title = 'Shop next'\n" }, 'main');
  await put(seed, 'main', { 'version.ts': '2\n' });
  await begin(bob, 'hotfix/row', 'main');
  await begin(alice, 'feat/rows', 'develop');
  await write(alice, LIST, row(3, 'feature'));
  const stop = await edit(bob, 3, 'fix');
  assert.equal(stop?.permissionDecision, 'deny');
  assert.doesNotMatch(stop.permissionDecisionReason, /coop adopt/);
  assert.match((await bob.coop('adopt', '--all', '--from', 'alice')).stderr, /did not start from main, which yours goes to/);

  await write(alice, LIST, START);
  await write(bob, LIST, row(3, 'fix'));
  const taken = await adopt(alice, '--all', '--from', 'bob');
  assert.match(taken, /Once it is on develop: commit, git fetch, coop restack/);
  assert.match((await alice.coop('stack')).stdout, /Once it is on develop:/);
  await write(alice, LIST, row(3, 'fix, more'));
  for (const dev of [alice, bob]) await commit(dev);
  await squash(seed, bob, 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  assert.match((await alice.coop('restack')).stderr, /is not on origin\/develop yet/);
  await git(seed, 'checkout', '-q', 'develop');
  await git(seed, 'merge', '-q', '--no-edit', 'main');
  await git(seed, 'push', '-q', 'origin', 'develop');
  await git(alice.clone, 'fetch', '-q', 'origin');
  assert.match((await alice.coop('restack')).stdout, /merged origin\/develop into your branch/);
  assert.equal(await merges(alice, 'develop'), true);
  assert.equal(await git(alice.clone, 'show', `HEAD:${LIST}`), row(3, 'fix, more'));
});

for (const how of ['squashed', 'merged']) {
  test(`a pull request that was ${how} and reverted on main: a conflict with its branch is told as git has it`, async (t) => {
    const { alice, bob, seed, write, commit } = await setup(t, ['alice', 'bob'], FILES);
    await write(alice, LIST, row(3, 'hers'));
    await commit(alice);
    if (how === 'squashed') await squash(seed, alice, 'main');
    else {
      await git(alice.clone, 'push', '-q', 'origin', 'feat/alice');
      await git(seed, 'fetch', '-q', 'origin');
      await git(seed, 'merge', '-q', '--no-ff', '--no-edit', 'origin/feat/alice');
    }
    await git(seed, 'revert', '--no-edit', ...(how === 'squashed' ? [] : ['-m', '1']), 'HEAD');
    await git(seed, 'push', '-q', 'origin', 'main');
    await begin(bob, 'feat/rows', 'main');
    // Her branch goes on, to be brought back later.
    await write(alice, LIST, row(3, 'hers').replace('  row12,', '  hers too,'));
    await commit(alice);
    await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git commit' } });
    await waitFor(async () => (await bob.who()).peers[0]?.commits?.length === 2, { what: 'her commits on his board' });
    const stop = await edit(bob, 3, 'his');
    await write(bob, LIST, row(3, 'his'));
    await commit(bob);
    await git(bob.clone, 'fetch', '-q', alice.clone, 'feat/alice');
    const clean = (await run('git', ['merge-tree', '--write-tree', 'HEAD', 'FETCH_HEAD'], { cwd: bob.clone })).code === 0;
    assert.equal(clean, how === 'merged', 'git');
    assert.equal(stop?.permissionDecision === 'deny', !clean);
    assert.match((await bob.coop('merge-check', LIST)).stdout, clean ? /merges cleanly$/m : /1 conflict/);
  });
}

test('an edit of lines that a newer develop changed is stopped for develop, and a file that a tool writes is taken from develop', async (t) => {
  const { alice, bob, seed, write } = await setup(t, ['alice', 'bob'], FILES);
  await put(seed, 'develop', { [TITLE]: "export const title = 'Shop next'\n" }, 'main');
  await begin(bob, 'feat/old', 'develop');
  await put(seed, 'develop', { [LIST]: row(5, 'develops') });
  await begin(alice, 'feat/new', 'develop');
  await write(alice, LIST, row(5, 'develops').replace('row12', 'hers'));
  await waitFor(async () => (await bob.who()).peers.some((peer) => peer.lights.some((light) => light.path === LIST)), { what: "alice's change" });
  assert.match((await edit(bob, 5, 'his'))?.permissionDecisionReason ?? '', /^coop: first run `git fetch`, then `git merge origin\/develop`.* a commit of develop that .* may be develop's\./);
  await git(bob.clone, 'fetch', '-q', 'origin');
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git fetch' } });
  assert.match((await edit(bob, 5, 'mine'))?.permissionDecisionReason ?? '', /would not merge with develop: develop has changed the same lines/);

  nameMain('refs/remotes/origin/develop');
  assert.match(generateAgain(), /takes develop's version of it/);
  nameMain(null);
});
