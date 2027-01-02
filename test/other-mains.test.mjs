// Teams that do not merge straight into main and leave it there: a pull request taken back.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, run, waitFor } from './helpers.mjs';
import { setup } from './three.mjs';

const [LIST, TITLE] = ['src/list.ts', 'src/title.ts'];
const START = `export const list = [\n${Array.from({ length: 20 }, (_, i) => `  row${i + 1},\n`).join('')}]\n`;
const FILES = { [LIST]: START, [TITLE]: "export const title = 'Shop'\n" };
const row = (n, text) => START.replace(`  row${n},`, `  ${text},`);

/** What `dev` is told when it is about to change a row. */
const edit = async (dev, n, text) => (await dev.hook('PreToolUse', { tool: 'Edit', file: LIST, toolInput: { old_string: `  row${n},\n`, new_string: `  ${text},\n` } })).json?.hookSpecificOutput;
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
