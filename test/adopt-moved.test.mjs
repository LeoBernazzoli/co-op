// What was taken from a teammate goes with the commit that has it, to the branch that commit is moved to, and to no other one (#530).
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { FILES, FRESH, HELP, LIST, NEW, NOTE, setup, TWO } from './three.mjs';

const MINE = TWO.replace('  second,\n', '  secondOfBob,\n').replace('  fifthOfAll,\n', '  fifthOfAll(bob),\n');

/** A commit on top of main that changes nothing: a branch made there is not where the checkout was. */
const elsewhere = async (g) => (await g('commit-tree', 'origin/main^{tree}', '-p', 'origin/main', '-m', 'another commit')).trim();

/** Bob took alice's list on `main` by mistake, changed one line of it and one of his own next to it, and committed. */
async function wrong(t, his = MINE) {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, LIST, TWO);
  await g('checkout', '-q', '-B', 'main', 'origin/main');
  await w.adopt(bob, LIST, '--from', 'alice');
  if (his !== TWO) await w.write(bob, LIST, his);
  await w.commit(bob);
  return { ...w, g };
}

for (const [how, move] of Object.entries({
  'a branch made on it, and a reset': async ({ g }) => {
    await g('branch', 'feat/right');
    await g('reset', '-q', '--keep', 'origin/main');
    await g('checkout', '-q', 'feat/right');
  },
  'git cherry-pick, onto a branch with a commit of its own that co-op has looked at': async ({ g, bob, ...w }) => {
    await g('checkout', '-q', '-b', 'feat/right', 'origin/main');
    await w.write(bob, NOTE, 'export const note = 2\n');
    await w.commit(bob);
    assert.deepEqual(await w.stack(bob), {});
    await g('cherry-pick', 'main');
  },
  'a stash, onto a branch with a commit of its own, while the daemon was away': async ({ g, bob }) => {
    await g('checkout', '-q', '-b', 'feat/right', 'origin/main');
    await g('commit', '-q', '--allow-empty', '-m', 'his own');
    await g('checkout', '-q', 'main');
    await bob.stop();
    await g('reset', '-q', '--soft', 'HEAD~1');
    await g('stash', '-q');
    await g('checkout', '-q', 'feat/right');
    await g('stash', 'pop', '-q');
    await g('commit', '-qam', 'bob, again');
  },
})) {
  test(`what was taken goes with a commit that is moved by ${how}`, async (t) => {
    const w = await wrong(t);
    const { alice, bob, g } = w;
    await move(w);
    assert.deepEqual(await w.stack(bob), { alice: [LIST] });
    assert.deepEqual((await w.own(bob)).filter((line) => !/note/.test(line)), ['-  second,', '+  secondOfBob,', '-  fifthOfAll,', '+  fifthOfAll(bob),']);
    await w.commit(alice);
    await w.land(alice);
    assert.equal((await w.restack(bob)).status, 'done');
    assert.equal(await g('show', `HEAD:${LIST}`), MINE);
    assert.deepEqual(await w.stack(bob), {});
    await w.write(bob, HELP, 'export const help = 2\n');
    await w.commit(bob);
    assert.deepEqual(await w.stack(bob), {}, 'nor is it found again');
    await w.land(bob);
    assert.equal(await w.onMain(LIST), MINE);
  });
}

test('what comes along to another branch without a commit is his own change there, until it is taken there too', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, LIST, '--from', 'alice');
  const his = TWO.replace('  third,\n', '  thirdOfBob,\n');
  await w.write(bob, LIST, his);
  await g('checkout', '-q', '-b', 'feat/right', await elsewhere(g));
  assert.deepEqual(await w.stack(bob), {});
  const edit = { tool: 'Edit', file: LIST, toolInput: { old_string: '  firstOfAll,\n', new_string: '  firstOfBob,\n' } };
  assert.equal((await bob.hook('PreToolUse', edit)).json?.hookSpecificOutput?.permissionDecision, 'deny');
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  assert.equal(w.read(bob, LIST), his);
});

test('a new file taken from a teammate is not passed on from another branch either, however it came there', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const g = (...args) => git(bob.clone, ...args);
  const other = await elsewhere(g);
  await w.write(alice, NEW, FRESH);
  await w.adopt(bob, NEW, '--from', 'alice');
  const refused = async (what) => {
    assert.deepEqual(await w.stack(bob), {}, what);
    assert.match((await carol.coop('show', NEW, '--from', 'bob')).stderr, /bob has no unmerged change to/, what);
  };
  await g('checkout', '-q', '-b', 'feat/along', other);
  await refused('it stayed on disk');
  // No scan comes between the two.
  await bob.stop();
  await g('checkout', '-q', '-b', 'feat/at-once', 'origin/main');
  await w.commit(bob);
  await refused('committed at once');
  await g('checkout', '-q', '-b', 'feat/one-file', other);
  await g('checkout', 'feat/at-once', '--', NEW);
  await refused('git checkout <branch> -- <file>');
  await g('checkout', '-q', '--detach');
  assert.match((await carol.coop('show', NEW, '--from', 'bob')).stderr, /bob has no unmerged change to/, 'a detached HEAD');
  await g('checkout', '-q', 'feat/one-file');
  // With a line of his own in it, it is his to give.
  await w.write(bob, NEW, `${FRESH}export const his = 1\n`);
  assert.match((await carol.coop('show', NEW, '--from', 'bob')).stdout, /^export const his = 1$/m);
});

test('a file taken from a teammate and not changed is nobody\'s edit on her branch or a detached HEAD either: a third one is not stopped for it, until it is changed there', async (t) => {
  const [LONG, MOVED] = ['src/long.ts', 'src/notes.ts'];
  const long = `export function long() {\n${Array.from({ length: 20 }, (_, i) => `  step${i}()\n`).join('')}}\n`;
  const w = await setup(t, undefined, { ...FILES, [LONG]: long, [NOTE]: long.replace('long', 'note') });
  const { alice, bob, carol } = w;
  const g = (...args) => git(bob.clone, ...args);
  const bobs = async () => (await carol.who()).peers.find((p) => p.user === 'bob');
  const edits = async (path, line) => {
    const { permissionDecision, permissionDecisionReason, additionalContext } = (await carol.hook('PreToolUse', { tool: 'Edit', file: path, toolInput: { old_string: `  step${line}()\n`, new_string: `  step${line}(carol)\n` } })).json?.hookSpecificOutput ?? {};
    return { stopped: permissionDecision === 'deny', text: permissionDecisionReason ?? additionalContext ?? '' };
  };
  renameSync(join(alice.clone, NOTE), join(alice.clone, MOVED));
  await w.write(alice, LONG, long.replace('step2()', 'step2(alice)'));
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);
  await w.commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:feat/alice');
  await g('fetch', '-q');
  for (const [branch, ...to] of [['detached@', '--detach'], ['feat/alice', '-b', 'feat/alice', 'origin/feat/alice']]) {
    await g('checkout', '-q', ...to);
    await bob.who();
    await waitFor(async () => (await bobs()).branch.startsWith(branch), { what: 'bob to be there' });
    assert.deepEqual((await bobs()).lights, [], branch);
    for (const path of [LONG, NOTE]) {
      const { stopped, text } = await edits(path, 15);
      assert.equal(stopped, false, `${branch}: ${text}`);
      assert.doesNotMatch(text, /bob/);
    }
  }
  // His by now: told as any other change, and there to be read.
  await w.write(bob, LONG, long.replace('step2()', 'step2(alice)').replace('step9()', 'step9(bob)'));
  const { stopped, text } = await edits(LONG, 9);
  assert.equal(stopped, true);
  assert.match(text, /- bob \(branch feat\/alice[^]*step9\(bob\)/);
  assert.match((await carol.coop('show', LONG, '--from', 'bob')).stdout, /step9\(bob\)/);
});

test('what was dropped stays dropped, though the commit is on two branches', async (t) => {
  const w = await wrong(t);
  const { bob, g } = w;
  await g('checkout', '-q', '-b', 'feat/right', 'origin/main');
  await g('commit', '-q', '--allow-empty', '-m', 'his own');
  await g('cherry-pick', 'main');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  await bob.coop('adopt', '--drop', '--all');
  await bob.stop();
  await g('commit', '-q', '--amend', '-m', 'bob, with a better message');
  assert.deepEqual(await w.stack(bob), {});
  await g('checkout', '-q', 'main');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
});

test('a branch without the version is not built on it: a teammate\'s, one with an earlier version, one with a part of it', async (t) => {
  // He committed her version as it is.
  const w = await wrong(t, TWO);
  const { alice, bob, g } = w;
  await w.commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:feat/hers');
  await g('fetch', '-q');
  await g('checkout', '-q', 'feat/hers');
  assert.deepEqual(await w.stack(bob), {}, 'hers, to have a look at it');
  // Only the first of two versions, or a part of one.
  await g('checkout', '-q', 'main');
  const next = TWO.replace('  third,\n', '  third,\n  extra,\n  another,\n');
  await w.write(alice, LIST, next);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await g('checkout', '-q', '-b', 'feat/first', 'origin/main');
  await g('cherry-pick', 'main~1');
  assert.deepEqual(await w.stack(bob), {}, 'the first version');
  await g('checkout', '-q', '-b', 'feat/part', 'origin/main');
  await w.write(bob, LIST, FILES[LIST].replace('  third,\n', '  third,\n  extra,\n  another,\n'));
  await w.commit(bob);
  assert.deepEqual(await w.stack(bob), {}, 'a part of the second');
  await g('checkout', '-q', '-b', 'feat/both', 'origin/main');
  await g('cherry-pick', 'main~1', 'main');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  // His own change alone, put on her branch: that is hers all the same.
  await g('checkout', '-q', 'main');
  await w.write(bob, LIST, next.replace('  second,\n', '  secondOfBob,\n'));
  await w.commit(bob);
  await w.commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:feat/hers-too');
  await g('fetch', '-q');
  await g('checkout', '-q', 'feat/hers-too');
  await g('cherry-pick', 'main');
  assert.deepEqual(await w.stack(bob), {}, 'hers, with a commit of his on it');
});

test('what was stashed on the branch it was taken on is built on nobody, also once a line of hers is changed; what comes back is hers, though all of it was rewritten', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.write(bob, LIST, TWO.replace('  firstOfAll,\n', '  firstOfBob,\n').replace('  fifthOfAll,\n', '  fifthOfBob,\n'));
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  await g('stash', '-q');
  assert.deepEqual(await w.stack(bob), {}, 'taken away');
  const HOT = FILES[LIST].replace('  first,\n', '  firstNow,\n');
  const edit = { tool: 'Edit', file: LIST, toolInput: { old_string: '  first,\n', new_string: '  firstNow,\n' } };
  assert.equal((await bob.hook('PreToolUse', edit)).json?.hookSpecificOutput?.permissionDecision, 'deny');
  await w.write(bob, LIST, HOT);
  assert.deepEqual(await w.stack(bob), {}, 'with a line of hers changed');
  await bob.stop();
  assert.deepEqual(await w.stack(bob), {}, 'with a new daemon');
  assert.match((await bob.coop('merge-check', LIST)).stdout, /1 conflict/);
  await g('checkout', '-q', '--', LIST);
  await g('stash', 'pop', '-q');
  assert.deepEqual(await w.stack(bob), { alice: [LIST] }, 'back');
  await g('checkout', '-q', '--', LIST);
  assert.deepEqual(await w.stack(bob), {}, 'away once more');
  await w.write(bob, LIST, HOT);
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  assert.notEqual((await w.restack(bob)).status, 'done');
  assert.equal(await g('show', `HEAD:${LIST}`), HOT);
});
