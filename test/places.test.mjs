// Places where co-op runs that are not a person's own laptop: a container, a network disk.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { baseCommit } from '../packages/daemon/src/git.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const FILE = 'src/a.ts';
const TEXT = [...'abcdefghi'].map((name) => `export const ${name} = 1;\n`).join('');
const change = (name) => TEXT.replace(`${name} = 1`, `${name} = 2`);
const edit = (name) => ({ session: name, tool: 'Edit', file: FILE, toolInput: { old_string: `const ${name} = 1;`, new_string: `const ${name} = 3;` } });

async function start(t, more) {
  const world = await makeWorld({ [FILE]: TEXT }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'tok');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', { COOP_SHARE_CODE: 'true', ...more[name] }));
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const one of [alice, bob]) await one.hook('SessionStart');
  /** alice's file becomes `text`, by a command. */
  const write = async (text) => {
    writeFileSync(join(alice.clone, FILE), text);
    await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'x' } });
  };
  const touched = async () => (await bob.who()).peers.find((peer) => peer.user === 'alice')?.lights[0]?.touchedAt;
  const stopped = async (name) => (await bob.hook('PreToolUse', edit(name))).json?.hookSpecificOutput?.permissionDecision === 'deny';
  return { write, touched, stopped, world, relay, bob };
}

test('without a temporary folder that it can write, an edit is tried all the same', async (t) => {
  // Under a file no folder can be made, by nobody and on no system.
  const none = join(import.meta.filename, 'none');
  const { write, touched, stopped } = await start(t, { bob: { TMPDIR: none, TEMP: none, TMP: none } });
  await write(change('c'));
  await waitFor(touched, { what: "alice's change" });
  assert.equal(await stopped('c'), true);
});

test('on a disk that keeps the time of a file in whole seconds, two versions within one are two', async (t) => {
  // Every file there is of the same second.
  const coarse = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const real = fs.statSync; fs.statSync = (...args) => { const stat = real(...args); if (stat && typeof stat.mtimeMs === 'number') stat.mtimeMs = stat.ctimeMs = 1_790_000_000_000; return stat; }; syncBuiltinESMExports();`;
  const { write, touched, stopped } = await start(t, { alice: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(coarse)}` } });
  await write(change('c'));
  const first = await waitFor(touched, { what: "alice's change" });
  assert.equal(await stopped('c'), true);
  await write(change('g'));
  await waitFor(async () => (await touched()) !== first, { what: 'the second version' });
  assert.equal(await stopped('g'), true);
});

test('in the clones that CI makes, without main, work counts from where the job began, also once it is committed (#1144)', async (t) => {
  const { stopped, world, relay, bob } = await start(t, {});
  const seed = join(world.dir, 'seed');
  const commit = async (dir, name) => {
    writeFileSync(join(dir, `${name}.txt`), name);
    await git(dir, 'add', '-A');
    await git(dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', name);
    return (await git(dir, 'rev-parse', 'HEAD')).trim();
  };
  const push = (ref) => git(seed, 'push', '-q', 'origin', `HEAD:${ref}`);
  for (const name of ['main1', 'main2', 'main3']) await commit(seed, name);
  await push('refs/heads/main');
  await git(seed, 'checkout', '-q', '-b', 'pr');
  const tip = await commit(seed, 'pr1');
  await push('refs/heads/pr');
  await git(seed, 'checkout', '-q', '--detach', 'HEAD~1');
  await commit(seed, 'main4');
  await git(seed, '-c', 'user.name=x', '-c', 'user.email=x@x', 'merge', '-q', '--no-edit', 'pr');
  const merged = (await git(seed, 'rev-parse', 'HEAD')).trim();
  await push('refs/pull/1/merge');

  const origin = `file://${join(world.dir, 'origin.git')}`;
  const clone = async (name, depth, ref) => {
    const dir = join(world.dir, name);
    mkdirSync(dir);
    await git(dir, 'init', '-q');
    await git(dir, 'remote', 'add', 'origin', origin);
    await git(dir, 'fetch', '-q', ...depth, 'origin', `+${ref}:refs/remotes/job`);
    await git(dir, 'checkout', '-q', '--force', 'refs/remotes/job');
    for (const [key, value] of [['name', name], ['email', 'ci@example.invalid']]) await git(dir, 'config', `user.${key}`, value);
    return dir;
  };
  // Cut at the job's commit; above it, where main's commits are in the history; and the merge commit of a pull request, with and without its parents.
  for (const [name, depth, ref, began] of [['one', 1, 'refs/heads/pr', tip], ['three', 3, 'refs/heads/pr', tip], ['pull', 1, 'refs/pull/1/merge', merged], ['parents', 2, 'refs/pull/1/merge', merged]]) {
    const dir = await clone(name, ['--depth', String(depth)], ref);
    assert.equal(await baseCommit(dir), began, `${name}: nothing committed`);
    await commit(dir, 'first');
    await git(dir, 'checkout', '-q', '-b', 'fix');
    await commit(dir, 'second');
    assert.equal(await baseCommit(dir), began, `${name}: two commits`);
  }
  // Not one that is whole.
  const whole = await clone('whole', [], 'refs/heads/pr');
  const own = await commit(whole, 'first');
  assert.equal(await baseCommit(whole), own);

  // Its work moved on top of what was pushed meanwhile; then the whole history, with main.
  await git(seed, 'checkout', '-q', 'pr');
  const next = await commit(seed, 'pr2');
  await push('refs/heads/pr');
  const one = join(world.dir, 'one');
  await git(one, 'pull', '-q', '--rebase', 'origin', 'pr');
  assert.equal(await baseCommit(one), next);
  await git(one, 'fetch', '-q', '--unshallow', 'origin');
  assert.equal(await baseCommit(one), (await git(seed, 'rev-parse', 'pr~2')).trim());

  // A teammate is stopped for what the job committed.
  const ci = developer('ci', join(world.dir, 'pull'), relay, 'tok', { COOP_SHARE_CODE: 'true' });
  t.after(() => ci.stop());
  writeFileSync(join(ci.clone, FILE), change('e'));
  await commit(ci.clone, 'third');
  await ci.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.find((peer) => peer.user === 'ci')?.lights.some((light) => light.path === FILE), { what: "the job's commit on the board" });
  assert.equal(await stopped('e'), true);
});
