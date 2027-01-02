// bob built on alice's branch, and she is on another one now: whose is merged first, and what is left to do (#529).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { git, run } from './helpers.mjs';
import { team } from './messages.mjs';
import { HELP, setup } from './three.mjs';

const [FORMAT, MOVED, COMMANDS] = ['src/format.ts', 'src/ui/format.ts', 'src/commands.ts'];
const lines = (name, changed = {}) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i + 1} = ${changed[i + 1] ?? i + 1}\n`).join('');

/** bob takes alice's format.ts and changes it; `next` is how she gets to the branch where she then moves that file, and changes a line of commands.ts that bob changed too; `also`: what else she puts then. */
async function story(t, next, also = {}) {
  const { alice, bob, sees } = await team(t, { [FORMAT]: lines('f'), [COMMANDS]: lines('c') });
  const g = (...args) => git(alice.clone, ...args);
  await alice.put({ [FORMAT]: lines('f', { 3: 30 }) });
  await sees(bob, FORMAT);
  await bob.adopt(FORMAT, '--from', 'alice');
  await bob.put({ [FORMAT]: lines('f', { 3: 30, 4: 40 }), [COMMANDS]: lines('c', { 5: 50 }) });
  await sees(alice, FORMAT);
  await alice.heard(/bob now builds on/);
  await g('commit', '-qam', 'alice');
  /** Her branch comes to main, `how` GitHub does it. */
  const land = async (...how) => {
    const seed = join(dirname(alice.clone), 'seed');
    await git(seed, 'config', 'user.name', 'Integrator');
    await git(seed, 'config', 'user.email', 'integrator@example.invalid');
    await g('push', '-q', 'origin', 'HEAD');
    await git(seed, 'fetch', '-q');
    await git(seed, 'merge', '-q', ...how, 'origin/feat/alice');
    if (how.includes('--squash')) await git(seed, 'commit', '-qm', 'alice (#1)');
    await git(seed, 'push', '-q', 'origin', 'HEAD:main');
    await g('fetch', '-q');
  };
  await next({ alice, g, land });
  mkdirSync(join(alice.clone, 'src/ui'), { recursive: true });
  await g('mv', FORMAT, MOVED);
  await alice.put({ [COMMANDS]: lines('c', { 5: 55 }), ...also });
  await sees(bob, COMMANDS);
  // The end of a turn waits for what git makes of the move as well.
  const byAlice = (await alice.heard(/commands\.ts as you have it now would not merge/)) + (await alice.said('Stop'));
  // Of the two files, in whatever order.
  const byBob = await bob.heard(/(?=[^]*commands\.ts as you have it now would not merge)(?=[^]*src\/format\.ts(, which you| is built on))/);
  const stack = (await bob.coop('stack')).stdout;
  return { alice, bob, byAlice, byBob, stack, hers: (await alice.coop('stack')).stdout, held: await bob.said('Stop') };
}

const FIRST = /built on (yours|alice's), so (yours|theirs) is merged first|(Their|Your) branch is merged first/;
const RESTACK = /alice is on another branch now than the one your branch is built on\. If that branch was merged: commit your work, git fetch, then coop restack\./;

const reworked = async ({ alice, g, land }) => {
  await alice.put({ [FORMAT]: lines('f', { 3: 33, 8: 80 }) });
  await g('commit', '-qam', 'rework');
  await land('--squash');
  await g('checkout', '-q', '-b', 'feat/next', 'origin/main');
};

for (const [how, next] of Object.entries({
  squashed: async ({ g, land }) => (await land('--squash'), g('checkout', '-q', '-b', 'feat/next', 'origin/main')),
  'merged, with the next branch started before that': async ({ alice, g, land }) => {
    await g('checkout', '-q', '-b', 'feat/next');
    await alice.who();
    await g('checkout', '-q', 'feat/alice');
    await land('--no-ff', '--no-edit');
    await g('checkout', '-q', 'feat/next');
    await g('rebase', '-q', 'origin/main');
  },
  'reworked and squashed': reworked,
  'reworked and squashed, in the reftable format': reworked,
})) {
  test(`a branch that was built on is on main, ${how}: the next one of its owner does not come first`, async (t) => {
    if (how.includes('reftable')) process.env.GIT_DEFAULT_REF_FORMAT = 'reftable';
    t.after(() => delete process.env.GIT_DEFAULT_REF_FORMAT);
    const { alice, bob, byAlice, byBob, stack, hers, held } = await story(t, next);
    for (const told of [byAlice, byBob, stack, hers, held]) assert.doesNotMatch(told, FIRST);
    // Only what she reworked is in his way: else git carries his change to where she moved the file.
    assert[how.startsWith('reworked') ? 'match' : 'doesNotMatch'](byAlice, /you deleted src\/format\.ts, which bob is changing: that is a conflict at merge time/);
    assert.match(byBob, /alice is on another branch now than the one your src\/format\.ts is built on.*then coop restack/);
    // Nor that her deletion conflicts, not even before the rest: once main is in his branch, git carries his change to where the file is.
    assert.doesNotMatch(byBob, /To take the deletion too|src\/format\.ts, which you are changing/);
    assert.match(stack, /their branch feat\/alice, .*\n.*src\/format\.ts.*\nalice is on another branch now, feat\/next, which is not merged before yours.* If that work was merged: commit, git fetch, coop restack\./);
    assert.match(held, RESTACK);
    assert.match(held, /your src\/commands\.ts does not merge with alice's unmerged version \(1 conflict\)\..*which is not merged before yours/);

    // What he is told to do, to the end: git finds the conflict that is left, and no other.
    await git(bob.clone, 'commit', '-qam', 'bob');
    await git(bob.clone, 'fetch', '-q');
    const restacked = await bob.coop('restack', ...(how.startsWith('reworked') ? ['--landed'] : []));
    assert.equal(restacked.code, 0, restacked.stderr);
    await git(alice.clone, 'commit', '-qam', 'next');
    await git(bob.clone, 'fetch', '-q', alice.clone, 'HEAD');
    const byGit = await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', 'FETCH_HEAD'], { cwd: bob.clone });
    assert.deepEqual(byGit.stdout.trim().split('\n').slice(1), [COMMANDS]);
    assert.match((await bob.coop('stack')).stdout, /is not built on a teammate's unmerged work/);
  });
}

for (const [how, next] of Object.entries({
  'is the one she is on': async () => {},
  'is under her new one, and not merged': ({ g }) => g('checkout', '-q', '-b', 'feat/next'),
  'was squashed onto her new one': async ({ g }) => {
    await g('checkout', '-q', '-b', 'feat/next', 'origin/main');
    await g('merge', '-q', '--squash', 'feat/alice');
    await g('commit', '-qm', 'again');
  },
})) {
  test(`a branch that was built on ${how}: it comes first, as before`, async (t) => {
    // With his line changed where she moved the file, or git carries his change there.
    const { byAlice, byBob, stack, held } = await story(t, next, { [MOVED]: lines('f', { 3: 30, 4: 44 }) });
    assert.match(byAlice, /you deleted src\/format\.ts, which bob is changing\. Their branch is built on yours, so yours is merged first/);
    assert.match(byBob, /alice deleted src\/format\.ts, which you/);
    assert.match(stack, /\nTheir branch is merged first\. Once it is on main/);
    assert.match(held, /Your branch is built on alice's, so theirs is merged first and cannot follow yours/);
    for (const told of [byBob, stack, held]) assert.doesNotMatch(told, /another branch now/);
  });
}

test('whose branch this one is built on is said by its name also when they have left the board', async (t) => {
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
  await w.write(bob, HELP, 'export const help = 2\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  // As after twelve hours away: the board of a daemon that starts without the relay is empty.
  await w.relay.stop();
  await alice.stop();
  assert.match((await alice.coop('stack')).stdout, /is built on bob's unmerged work \(their branch feat\/bob, offline\)/);
});
