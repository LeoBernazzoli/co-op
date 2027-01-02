// What a checkout keeps of weeks of work ends by itself, and does not slow its hooks down.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Stack, snapshotHash } from '../packages/daemon/src/stack.ts';
import { developer, git, makeWorld, removeTree, startRelay, waitFor } from './helpers.mjs';
import { FILE, setup, START, told } from './many-people.mjs';

test('a conflict with a checkout that is not on the board any more costs a hook no look at the file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-reads-'));
  t.after(() => removeTree(dir));
  const [log, preload] = [join(dir, 'log'), join(dir, 'reads.mjs')];
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const { readFileSync, appendFileSync } = fs;
fs.readFileSync = (path, ...more) => (String(path).endsWith('list.ts') && appendFileSync(${JSON.stringify(log)}, '.'), readFileSync(path, ...more));
syncBuiltinESMExports();`);
  const { alice, teammate, relay } = await setup(t, { [FILE]: START, 'src/other.ts': START }, { NODE_OPTIONS: `--import ${pathToFileURL(preload)}` });
  const reads = () => (existsSync(log) ? readFileSync(log, 'utf8').length : 0);
  await teammate('bob', { [FILE]: START.replace('  row10,', '  bob,') });
  writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
  assert.match(await told(alice, { tool: 'Edit', file: FILE }), /bob/);
  assert.ok(reads() > 0);

  await relay.stop();
  await waitFor(async () => !(await alice.who()).peers.length, { what: 'an empty board' });
  const before = reads();
  for (let i = 0; i < 10; i++) await alice.hook('PostToolUse', { tool: 'Read', file: 'src/other.ts' });
  // Once or twice is a look at the working tree that came in between: a hook that asks reads it each time.
  assert.ok(reads() - before < 5, `${reads() - before} times in 10 hooks`);
});

test('a branch that is gone keeps no ref, and what it had taken goes after 60 days', async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice']);
  t.after(() => world.cleanup());
  const root = world.clones.alice;
  const state = join(root, '.git', 'coop');
  mkdirSync(join(state, 'snapshots'), { recursive: true });
  const day = 24 * 3_600_000;
  const taken = (text, days) => {
    writeFileSync(join(state, 'snapshots', snapshotHash(text)), text);
    return { adopted: [{ path: FILE, hash: snapshotHash(text), from: 'bob-client', user: 'bob', at: Date.now() - days * day }] };
  };
  const branches = { 'feat/gone': taken('gone\n', 61), 'feat/lately': taken('lately\n', 59), 'feat/here': taken('here\n', 61) };
  writeFileSync(join(state, 'stack.json'), JSON.stringify({ v: 1, on: 'main', dropped: [], branches }));
  await git(root, 'branch', 'feat/here');
  // The last one was made in a worktree that is no more: nothing here knows of it.
  for (const branch of [...Object.keys(branches), 'feat/worktree']) await git(root, 'update-ref', `refs/coop/base/${branch}`, 'HEAD');

  await new Stack({ root, gitDir: join(root, '.git') }, () => {}).arrive('main');
  assert.equal((await git(root, 'for-each-ref', '--format=%(refname)', 'refs/coop')).trim(), 'refs/coop/base/feat/here');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(state, 'stack.json'), 'utf8')).branches), ['feat/lately', 'feat/here']);
  assert.deepEqual(['gone\n', 'lately\n', 'here\n'].map((text) => existsSync(join(state, 'snapshots', snapshotHash(text)))), [false, true, true]);
});

test('sessions that were killed do not push the one at work out of what a restart brings back', async (t) => {
  const world = await makeWorld({ [FILE]: START }, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'week-token');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'week-token'));
  t.after(async () => {
    for (const one of [alice, bob]) await one.stop();
    await relay.stop();
    world.cleanup();
  });
  await Promise.all([alice, bob].map((one) => one.hook('SessionStart')));
  await alice.hook('UserPromptSubmit', { prompt: 'Sort the list' });
  await alice.stop();
  const memory = join(alice.clone, '.git', 'coop', 'memory.json');
  const saved = JSON.parse(readFileSync(memory, 'utf8'));
  const old = Date.now() - 48 * 3_600_000;
  const killed = Array.from({ length: 50 }, (_, i) => ({ id: `killed-${i}`, prompt: `Old work ${i}`, promptAt: old, lastSeen: old }));
  writeFileSync(memory, JSON.stringify({ ...saved, sessions: [...killed, ...saved.sessions] }));

  await alice.hook('PostToolUse', { tool: 'Read', file: FILE });
  await waitFor(async () => (await bob.who()).peers.some((peer) => peer.user === 'alice' && peer.online && peer.what === 'Sort the list'), { what: 'what alice works on' });
  assert.deepEqual(JSON.parse(readFileSync(memory, 'utf8')).sessions.map((one) => one.prompt), ['Sort the list']);
});
