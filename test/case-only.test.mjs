// #623: a rename that changes only upper and lower case. On a Mac and on Windows the old name still opens the file,
// so co-op took it for one that is there; to git it is renamed, there as on Linux.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, run } from './helpers.mjs';
import { put, setup } from './restructure.mjs';

const text = (name) => ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((line) => `export const ${name}_${line} = '${line}';\n`).join('\n');
const PATIENT = { COOP_TRIAL_WAIT_MS: '10000' };

test('one side renames it so: both are told where git stops, and what git carries over merges (#623)', async (t) => {
  const { alice, bob, sees, heard } = await setup(t, Object.fromEntries(['gone', 'moved', 'edited', 'same'].map((name) => [`src/${name}.ts`, text(name)])), PATIENT);
  const move = (dev, from, to) => git(dev.clone, 'mv', `src/${from}.ts`, to);
  for (const [from, to] of [['gone', 'Gone'], ['moved', 'Moved'], ['edited', 'Edited'], ['same', 'Same']]) await move(alice, from, `src/${to}.ts`);
  put(alice.clone, 'src/Edited.ts', text('edited').replace("'one'", "'1'"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  rmSync(join(bob.clone, 'src/gone.ts'));
  mkdirSync(join(bob.clone, 'other'));
  await move(bob, 'moved', 'other/moved.ts');
  await move(bob, 'same', 'src/Same.ts');
  put(bob.clone, 'src/edited.ts', text('edited').replace("'six'", "'6'"));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/gone.ts', 'other/moved.ts', 'src/Same.ts', 'src/edited.ts']);
  await sees(bob, alice, ['src/gone.ts', 'src/Gone.ts', 'src/moved.ts', 'src/Edited.ts']);

  const checked = async (dev) => Object.fromEntries(JSON.parse((await dev.coop('merge-check', '--json')).stdout).files.map(({ path, split, error, whole, conflicts }) => [path, split ?? error ?? whole ?? conflicts.length]));
  assert.deepEqual(await checked(alice), { 'src/Same.ts': 0, 'src/edited.ts': 0, 'src/gone.ts': ['src/Gone.ts', null], 'src/moved.ts': ['src/Moved.ts', 'other/moved.ts'], 'src/same.ts': 0 });
  assert.deepEqual(await checked(bob), { 'src/Same.ts': 0, 'src/edited.ts': 0, 'src/gone.ts': [null, 'src/Gone.ts'], 'src/moved.ts': ['other/moved.ts', 'src/Moved.ts'], 'src/same.ts': 0 });
  await heard(alice, /you moved src\/gone\.ts to src\/Gone\.ts, and bob deleted it: that is a conflict at merge time/);
  await heard(bob, /you moved src\/moved\.ts to other\/moved\.ts, and alice moved it to src\/Moved\.ts: that is a conflict at merge time/);

  // As git has it.
  for (const dev of [alice, bob]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', dev.name);
    await git(dev.clone, 'push', '-q', 'origin', `HEAD:refs/heads/done/${dev.name}`);
  }
  await git(alice.clone, 'fetch', '-q');
  const { stdout } = await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'origin/done/alice', 'origin/done/bob'], { cwd: alice.clone });
  assert.deepEqual(stdout.trim().split('\n').slice(1).sort(), ['other/moved.ts', 'src/Gone.ts', 'src/Moved.ts', 'src/moved.ts']);
});

test('deleted here with git not told of it, and built on their rename: their file is there after the restack (#623)', async (t) => {
  const { alice, bob, sees, adopt, land } = await setup(t, { 'src/help.ts': text('help') }, PATIENT);
  await git(bob.clone, 'mv', 'src/help.ts', 'src/Help.ts');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  rmSync(join(alice.clone, 'src/help.ts'));
  put(alice.clone, 'README.md', 'hers\n');
  await alice.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/help.ts', 'src/Help.ts']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  assert.deepEqual((await land()).filter((path) => /help/i.test(path)), ['src/Help.ts']);
});
