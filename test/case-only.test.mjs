// #623: a rename that changes only upper and lower case. On a Mac and on Windows the old name still opens the file,
// so co-op took it for one that is there; to git it is renamed, there as on Linux.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, run, waitFor } from './helpers.mjs';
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
  // The answer to the call that moved them can say it already (#910).
  const atOnce = (await bob.hook('PostToolUse', { tool: 'Bash' })).stdout;
  await sees(alice, bob, ['src/gone.ts', 'other/moved.ts', 'src/Same.ts', 'src/edited.ts']);
  await sees(bob, alice, ['src/gone.ts', 'src/Gone.ts', 'src/moved.ts', 'src/Edited.ts']);

  const checked = async (dev) => Object.fromEntries(JSON.parse((await dev.coop('merge-check', '--json')).stdout).files.map(({ path, split, error, whole, conflicts }) => [path, split ?? error ?? whole ?? conflicts.length]));
  assert.deepEqual(await checked(alice), { 'src/Same.ts': 0, 'src/edited.ts': 0, 'src/gone.ts': ['src/Gone.ts', null], 'src/moved.ts': ['src/Moved.ts', 'other/moved.ts'], 'src/same.ts': 0 });
  assert.deepEqual(await checked(bob), { 'src/Same.ts': 0, 'src/edited.ts': 0, 'src/gone.ts': [null, 'src/Gone.ts'], 'src/moved.ts': ['other/moved.ts', 'src/Moved.ts'], 'src/same.ts': 0 });
  await heard(alice, /you moved src\/gone\.ts to src\/Gone\.ts, and bob deleted it: that is a conflict at merge time/);
  const his = /you moved src\/moved\.ts to other\/moved\.ts, and alice moved it to src\/Moved\.ts: that is a conflict at merge time/;
  if (!his.test(atOnce)) await heard(bob, his);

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

test('main renamed it so: who has the older main is told to merge it, not stopped where git merges (#623)', async (t) => {
  const { alice, bob, sees, heard } = await setup(t, { 'src/button.tsx': text('button') }, PATIENT);
  await git(alice.clone, 'mv', 'src/button.tsx', 'src/Button.tsx');
  await git(alice.clone, 'commit', '-qm', 'tidy up');
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:main');
  await git(bob.clone, 'fetch', '-q');
  put(alice.clone, 'src/Button.tsx', text('button').replace("'one'", "'1'"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  // Not the old name too, as before her commit was on main.
  await waitFor(async () => (await bob.who()).peers[0]?.lights.map((light) => light.path).join() === 'src/Button.tsx', { what: 'her change alone' });

  // Where the disk has one file for both names, his agent may take it by hers.
  const names = ['src/button.tsx', ...(existsSync(join(bob.clone, '.GIT')) ? ['src/Button.tsx'] : [])];
  const said = async (dev, file, from) => (await dev.hook('PreToolUse', { session: file + from, tool: 'Edit', file, toolInput: { old_string: `'${from}'`, new_string: "'new'" } })).json?.hookSpecificOutput ?? {};
  for (const name of names) assert.doesNotMatch(JSON.stringify(await said(bob, name, 'six')), /deny|trial merge/, name);
  put(bob.clone, 'src/button.tsx', text('button').replace("'six'", "'6'"));
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/button.tsx' });
  await heard(bob, /main moved src\/button\.tsx to src\/Button\.tsx, where alice has unmerged changes to it/);
  await sees(alice, bob, ['src/button.tsx']);
  assert.doesNotMatch(JSON.stringify(await said(alice, 'src/Button.tsx', 'six')), /trial merge/);

  // As git has it: hers and his merge. Then he does as told, and it is one file to both.
  await git(bob.clone, 'commit', '-qam', 'his');
  await git(alice.clone, 'commit', '-qam', 'hers');
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:refs/heads/done/alice');
  await git(bob.clone, 'fetch', '-q');
  assert.equal((await run('git', ['merge-tree', '--write-tree', 'HEAD', 'origin/done/alice'], { cwd: bob.clone })).code, 0);
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/Button.tsx']);
  assert.equal((await said(bob, 'src/Button.tsx', 'one')).permissionDecision, 'deny');
});
