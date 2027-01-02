// Building on a teammate's work with three developers (#13): what landed, deletions included, is neither undone nor tried again.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { carries } from '../packages/daemon/src/stack.ts';
import { developer, git, makeWorld, run, waitFor } from './helpers.mjs';
import { ALICE, BOB, CAROL, FILES, FLOW, HELP, LIST, NOTE, TOKEN, chain, said, setup } from './three.mjs';

test('a deletion in the middle of a chain is not undone by the branch on top', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, 'src/extra.ts', 'export const extra = true\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  await git(alice.clone, 'rm', '-qf', '--ignore-unmatch', 'src/extra.ts');
  await run('rm', ['-f', join(alice.clone, 'src/extra.ts')]);
  await w.write(alice, NOTE, 'export const note = 2\n');
  await waitFor(async () => (await carol.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === 'src/extra.ts')), { what: "alice's deletion" });
  await w.adopt(carol, '--all', '--from', 'alice');
  const again = await carol.coop('adopt', 'src/extra.ts', '--from', 'bob');
  assert.match(again.stderr, /is here inside alice's version/);
  assert.equal(existsSync(join(carol.clone, 'src/extra.ts')), false);
  await w.write(carol, LIST, FILES[LIST].replace('  third,\n', '  third,\n  carols,\n'));
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  assert.equal((await w.restack(alice)).status, 'done');
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await git(w.seed, 'ls-tree', '--name-only', 'HEAD', 'src/extra.ts'), '');
  assert.equal(await w.onMain(NOTE), 'export const note = 2\n');
});

test('of a file with a git filter that an earlier co-op took, the branch on top gets the deletion and not the text below it (#489)', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, HELP, 'export const masked = true\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  writeFileSync(join(alice.clone, '.git/info/attributes'), `${HELP} filter=mask\n`);
  // Linux gives a file the time of its last tick, a few milliseconds behind the clock.
  const before = Date.now() - 100;
  rmSync(join(alice.clone, HELP));
  await w.write(alice, NOTE, 'export const note = 2\n');
  await waitFor(async () => (await carol.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === HELP && l.touchedAt >= before)), { what: "alice's deletion" });
  await w.adopt(carol, '--all', '--from', 'alice');
  assert.deepEqual((await w.stack(carol)).alice.sort(), [HELP, NOTE]);
  assert.equal(existsSync(join(carol.clone, HELP)), false);
  const kept = join(carol.clone, '.git/coop/snapshots');
  for (const name of readdirSync(kept)) assert.doesNotMatch(readFileSync(join(kept, name), 'utf8'), /masked/);
});

/** What an agent that finishes, reads or asks is told about FLOW: nothing of a version that is in its branch. */
async function assertQuiet(dev, from) {
  assert.match((await dev.coop('merge-check', FLOW, '--from', from)).stdout, /merges/);
  assert.equal((await dev.hook('Stop')).stdout, '', `${dev.name} is not held`);
  assert.doesNotMatch((await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).stdout, /not merge|conflict/);
}

test('a version that landed is not tried again after a restack, though its owner has not fetched; their newer changes are (#105)', async (t) => {
  const w = await chain(t);
  const { alice, bob } = w;
  for (const dev of [bob, alice]) await w.commit(dev);
  await w.land(bob, []);
  // Main moves on in the same file.
  const TOP = '// flow, for everyone\n';
  writeFileSync(join(w.seed, FLOW), TOP + BOB);
  await git(w.seed, 'commit', '-qam', 'a comment');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  assert.equal((await w.restack(alice)).status, 'done');
  assert.equal(w.read(alice), TOP + ALICE);

  // Bob's checkout has not looked at itself since he committed: his commit counts all the same.
  await waitFor(async () => (await bob.coop('show', FLOW, '--from', 'alice')).stdout.includes(TOP), { what: "bob to see alice's restacked version" });
  const told = await bob.hook('PostToolUse', { tool: 'Write', file: FLOW, toolInput: { content: BOB } });
  assert.doesNotMatch(told.stdout, /not merge/);

  await assertQuiet(alice, 'bob');
  const read = await alice.hook('PreToolUse', { session: 'later', tool: 'Read', file: FLOW });
  assert.doesNotMatch(read.stdout, /not include their work/);
  await w.write(alice, FLOW, `${TOP + ALICE}// alice's\n`);
  await assertQuiet(alice, 'bob');
  // Bob's checkout knows neither that main nor that alice's branch is no longer built on his.
  await assertQuiet(bob, 'alice');

  // Bob goes on, without fetching: elsewhere in the file, then on the line alice changed.
  const shown = async (text) => waitFor(async () => (await alice.coop('show', FLOW, '--from', 'bob')).stdout.includes(text), { what: `alice to see ${text}` });
  await w.write(bob, FLOW, BOB.replace('openStore(options)', 'openStore(options, now)'));
  await shown('options, now');
  await assertQuiet(alice, 'bob');
  await w.write(bob, FLOW, BOB.replace('sortEverything(options)', 'sortEverything(options, byName)'));
  await shown('byName');
  await waitFor(async () => /1 conflict/.test((await alice.coop('merge-check', FLOW)).stdout), { what: 'the new conflict' });
  assert.match((await alice.hook('Stop')).stdout, /flow\.ts/);
});

test('a branch that landed without ever being shared is not tried against one that has main in it, on either side (#105)', async (t) => {
  const w = await setup(t);
  const { bob, carol } = w;
  await w.write(bob, FLOW, BOB);
  await w.commit(bob);
  await w.land(bob, [carol]);
  await git(carol.clone, 'merge', '-q', 'origin/main');
  await w.write(carol, FLOW, ALICE);
  await assertQuiet(carol, 'bob');
  await assertQuiet(bob, 'carol');
});

test('once all it was built on has landed, coop restack names the files in which a plain merge conflicts (#495)', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, FLOW, BOB);
  for (const dev of [alice, carol]) await w.adopt(dev, '--all', '--from', 'bob');
  await w.write(alice, FLOW, ALICE);
  await w.write(carol, FLOW, BOB.replace('sortEverything(options)', 'sortEverything(options, byName)'));
  for (const dev of [bob, alice, carol]) await w.commit(dev);
  await w.land(bob);
  for (const dev of [alice, carol]) assert.equal((await w.restack(dev)).status, 'done');
  await w.land(alice);
  assert.match((await carol.coop('restack')).stderr, /a plain git merge is what it needs, and git finds conflicts in `src\/flow\.ts`, to solve in that merge\. If coop adopt/);
  await assert.rejects(git(carol.clone, 'merge', '-q', 'origin/main'), 'as git says too');
});

test('coop restack promises a plain merge only when git made it from the branch itself, and names a few of many files in conflict (#523)', async (t) => {
  const files = (line) => Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.ts`, `one\n${line}\nthree\n`]));
  const { dir, clones, cleanup } = await makeWorld(files('two'), ['alice']);
  t.after(cleanup);
  const seed = join(dir, 'seed');
  for (const [clone, line] of [[seed, 'main'], [clones.alice, 'alice']]) {
    for (const [path, text] of Object.entries(files(line))) writeFileSync(join(clone, path), text);
    await git(clone, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-qam', line);
  }
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(clones.alice, 'fetch', '-q');
  await git(clones.alice, 'branch', 'orphan', (await git(clones.alice, 'commit-tree', '-m', 'x', 'HEAD^{tree}')).trim());
  const alice = developer('alice', clones.alice, { url: '' }, '');
  t.after(() => alice.stop());
  const says = async (...args) => (await alice.coop('restack', ...args)).stderr;
  const conflicts = /a plain git merge is what it needs, and git finds conflicts in `f0\.ts`, .*`f7\.ts` and 2 more, to solve in that merge\./;
  assert.match(await says(), conflicts);
  assert.match(await says('--onto', 'HEAD^'), /a plain git merge is all it needs\./);
  assert.match(await says('--onto', 'nowhere'), /^coop: nowhere is not a commit this checkout knows/);
  assert.match(await says('--onto', 'orphan'), /^coop: this branch and orphan have no commit in common/);
  // Where it stops, HEAD is main.
  await assert.rejects(git(clones.alice, 'rebase', '-q', 'origin/main'));
  assert.match(await says(), conflicts);
});

test('coop restack says to commit first where git would refuse the plain merge for work that is not committed, and only there (#532)', async (t) => {
  const { dir, clones, cleanup } = await makeWorld({ 'a.ts': 'one\n', 'b.ts': 'one\n' }, ['alice']);
  t.after(cleanup);
  const seed = join(dir, 'seed');
  for (const path of ['a.ts', 'new.ts']) writeFileSync(join(seed, path), 'main\n');
  await git(seed, 'add', '-A');
  await git(seed, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-qm', 'main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(clones.alice, 'fetch', '-q');
  await git(clones.alice, 'commit', '-q', '--allow-empty', '-m', 'hers');
  const alice = developer('alice', clones.alice, { url: '' }, '');
  t.after(() => alice.stop());
  const write = (path, text) => writeFileSync(join(clones.alice, path), text);
  const says = async () => (await alice.coop('restack')).stderr;
  const first = (names) => `coop: commit your work first: ${names} not committed (git add, git commit). Then run this command again.\n`;
  const refused = () => assert.rejects(git(clones.alice, 'merge', '-q', '--no-edit', 'origin/main'), /would be overwritten by merge/);
  // On the line that main changed, and a new file that main has too.
  write('a.ts', 'alice\n');
  write('new.ts', 'alice\n');
  assert.equal(await says(), first('`a.ts`, `new.ts` are'));
  await refused();
  // What the merge does not write is in its way only when it is staged.
  await git(clones.alice, 'checkout', '-q', 'a.ts');
  rmSync(join(clones.alice, 'new.ts'));
  write('b.ts', 'alice\n');
  write('hers.ts', 'alice\n');
  assert.match(await says(), /a plain git merge is all it needs\./);
  await git(clones.alice, 'add', 'b.ts');
  assert.equal(await says(), first('`b.ts` is'));
  await refused();
  await git(clones.alice, 'reset', '-q');
  await git(clones.alice, 'merge', '-q', '--no-edit', 'origin/main');
});

const FIRST = "coop: first run `git fetch`: a teammate's branch starts from a commit of main that this clone does not have, and your change may be on it already.\n";
/** Whether an edit of FLOW is stopped, and what its agent is told of it. */
const stopOf = async (dev, from, to) => (await dev.hook('PreToolUse', { tool: 'Edit', file: FLOW, toolInput: { old_string: from, new_string: to } })).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const push = async (dir, ...args) => {
  for (const each of args) await git(dir, ...each);
  await git(dir, 'push', '-q', 'origin', 'HEAD:main');
};

for (const how of ['--no-ff', '--ff-only']) {
  test(`merged with its commits (${how}), and not fetched yet: what they made of those lines is no conflict for their owner, and a new change to them is stopped`, async (t) => {
    const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
    const his = FILES[FLOW].replace('load()', 'load(tax)');
    await w.write(bob, FLOW, his);
    await w.write(bob, HELP, 'export const help = 2\n');
    await w.adopt(alice, '--all', '--from', 'bob');
    await w.write(alice, FLOW, FILES[FLOW].replace('load()', 'load(tax, rate)'));
    for (const dev of [bob, alice]) await w.commit(dev);
    await git(bob.clone, 'push', '-q', 'origin', 'HEAD');
    // This one is not on main.
    const next = his.replace('save()', 'save(1)');
    await w.write(bob, FLOW, next);
    await w.commit(bob);
    await waitFor(async () => (await bob.who()) && (await alice.who()).peers[0].commits?.length === 2, { what: "alice to see bob's commits" });
    await push(w.seed, ['fetch', '-q', 'origin'], ['merge', '-q', how, '-m', 'merged', 'origin/feat/bob']);
    await git(alice.clone, 'fetch', '-q', 'origin');
    assert.equal((await w.restack(alice)).status, 'done');
    await git(alice.clone, 'rm', '-q', HELP);
    await git(alice.clone, 'commit', '-qm', 'no help');
    await alice.who();
    await waitFor(async () => (await bob.who()).peers.some((p) => !p.builtOn && p.lights.length === 2), { what: "bob to see alice's branch after the restack" });

    await git(bob.clone, 'fetch', '-q', alice.clone, 'HEAD');
    await git(bob.clone, 'merge-tree', '--write-tree', 'HEAD', 'FETCH_HEAD');
    const { stdout } = await bob.coop('merge-check');
    assert.deepEqual(stdout.match(/merges cleanly$/gm)?.length, 2, `as git says: ${stdout}`);
    assert.equal((await bob.hook('Stop')).stdout, '');
    assert.match(await stopOf(bob, 'load(tax)', 'load(all)'), /1 conflict added/);
    assert.equal(await stopOf(bob, 'save(1)', 'save(2)'), '');
  });
}

test('an edit of lines that a newer main changed is stopped as that, and not as the unmerged work of the teammate who has that main', async (t) => {
  const { alice, bob, carol, ...w } = await setup(t);
  const taxed = FILES[FLOW].replace('load()', 'load(tax)');
  writeFileSync(join(w.seed, FLOW), taxed);
  await push(w.seed, ['commit', '-qam', "somebody else's, by now on main"]);
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await w.write(alice, FLOW, taxed.replace('save()', 'save(1)'));
  await waitFor(async () => (await bob.who()).peers.some((p) => p.lights.some((l) => l.path === FLOW)), { what: "alice's change" });
  const edit = async (session, from, to, dev = bob) => (await dev.hook('PreToolUse', { session, tool: 'Edit', file: FLOW, toolInput: { old_string: from, new_string: to } })).json?.hookSpecificOutput?.permissionDecisionReason ?? '';

  assert.match(await edit('one', 'load()', 'load(7)'), /^coop: first run `git fetch`, then `git merge origin\/main`.* may be main's/);

  await git(bob.clone, 'fetch', '-q', 'origin');
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git fetch' } });
  const stop = await edit('two', 'load()', 'load(7)');
  assert.match(stop, /main has changed the same lines.*`git merge origin\/main`/s);
  assert.doesNotMatch(stop, /coop adopt|alice/);
  // Her own line is hers, whatever main has elsewhere in the file.
  const hers = await edit('three', 'save()', 'save(7)');
  assert.match(hers, /^coop: stop before .*alice.*coop adopt --all --from alice/s);

  await git(bob.clone, 'merge', '-q', '--ff-only', 'origin/main');
  assert.equal(await edit('four', 'load(tax)', 'load(7)'), '', 'as the stop said: it merges with main and with hers');

  // Once she has rewritten main's line herself it is her work that collides, with main merged or not.
  // As above.
  const before = Date.now() - 100;
  await w.write(alice, FLOW, taxed.replace('load(tax)', 'load(tax, rate)'));
  await git(carol.clone, 'fetch', '-q', 'origin');
  for (const [dev, from] of [[bob, 'load(tax)'], [carol, 'load()']]) {
    await waitFor(async () => (await dev.who()).peers.some((p) => p.lights.some((l) => l.path === FLOW && l.touchedAt >= before)), { what: `${dev.name} to see her new version` });
    assert.match(await edit('five', from, 'load(8)', dev), /^coop: stop before .*alice.*coop adopt --all --from alice/s, dev.name);
  }
});

for (const [how, land] of [
  ['a squash', [['merge', '-q', '--squash', 'origin/feat/bob'], ['commit', '-qm', 'squashed']]],
  ['a rebase', [['cherry-pick', 'origin/main..origin/feat/bob']]],
]) {
  test(`merged by ${how}, and not fetched yet: a conflict with who built on it is told with the fetch first, and is gone after it (#409)`, async (t) => {
    const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
    await w.write(bob, FLOW, FILES[FLOW].replace('load()', 'load(tax)'));
    await w.write(bob, HELP, 'export const help = 2\n');
    await w.adopt(alice, '--all', '--from', 'bob');
    await w.write(alice, FLOW, FILES[FLOW].replace('load()', 'load(tax, rate)'));
    for (const dev of [bob, alice]) await w.commit(dev);
    // Bob has her version as it was then: her restack leaves the file, and changes what it comes from.
    await bob.coop('merge-check');
    await git(bob.clone, 'push', '-q', 'origin', 'HEAD');
    await push(w.seed, ['fetch', '-q', 'origin'], ...land);
    await git(alice.clone, 'fetch', '-q', 'origin');
    assert.equal((await w.restack(alice)).status, 'done');
    await git(alice.clone, 'rm', '-q', HELP);
    await alice.who();
    await waitFor(async () => (await bob.who()).peers.some((p) => !p.builtOn && p.lights.length === 2), { what: "bob to see alice's branch after the restack" });

    const content = FILES[FLOW].replace('load()', 'load(tax)').replace('save()', 'save(1)');
    writeFileSync(join(bob.clone, FLOW), content);
    const told = (await bob.hook('PostToolUse', { tool: 'Write', file: FLOW, toolInput: { content } })).json?.hookSpecificOutput?.additionalContext ?? '';
    assert.ok(told.includes(FIRST) && told.indexOf(FIRST) < told.indexOf(`${FLOW} as you have it now would not merge`), told);
    const check = async () => (await bob.coop('merge-check', FLOW)).stdout;
    assert.ok((await check()).includes(`${FIRST}\nTwo changes to a file merge only when`), await check());
    // As on main, it is held for the deletion: that may be of what is on main already.
    assert.match((await bob.hook('Stop')).json?.reason, /first run `git fetch`[^]*alice deleted or moved src\/help\.ts/);
    // The trials of all that are over by then: what follows is of the fetch alone.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await git(bob.clone, 'fetch', '-q', 'origin');
    await waitFor(async () => (await said(bob)).includes(`${FLOW} now merges cleanly with alice's unmerged version`), { what: 'the answer after the fetch' });
    // A squash is not his commit to git, which starts from before it until he merges main (#531).
    assert.match(await check(), /merges cleanly once you have merged main \(git merge origin\/main\)$/m);
  });
}

test('he goes on on a branch that was squashed, and she changes what is on main of it: both are told that he has to merge main, once, and nobody is stopped (#531)', async (t) => {
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
  const his = FILES[FLOW].replace('load()', 'load(tax)');
  await w.write(bob, FLOW, his);
  await w.commit(bob);
  await w.land(bob);
  await git(alice.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await bob.hook('SessionStart', { session: 'other' });
  await w.write(bob, FLOW, his.replace('save()', 'save(1)'));
  await w.write(alice, FLOW, his.replace('load(tax)', 'load(tax, rate)'));
  const BEHIND = /a part of your branch is on main already, and alice changed src\/flow\.ts there since\. Commit, then git merge origin\/main, before/;
  await waitFor(async () => BEHIND.test(await said(bob)), { what: 'bob to hear that he has to merge main' });
  const edit = (await bob.hook('PreToolUse', { tool: 'Edit', file: FLOW, toolInput: { old_string: 'save(1)', new_string: 'save(2)' } })).json?.hookSpecificOutput;
  assert.equal(edit?.permissionDecision, undefined);
  assert.match(edit.additionalContext, /merges with their version once you have merged main \(git merge origin\/main\)\./);
  await w.write(bob, FLOW, his.replace('save()', 'save(2)'));
  assert.doesNotMatch(await said(bob), BEHIND, 'once');
  const check = async (dev) => (await dev.coop('merge-check', FLOW)).stdout;
  assert.match(await check(bob), /merges cleanly once you have merged main/);
  assert.match(await check(alice), /merges cleanly once they have merged main$/m);

  // As git says: with hers on main his branch does not merge, unless it has the main before that.
  for (const dev of [alice, bob]) await w.commit(dev);
  await git(alice.clone, 'fetch', '-q', bob.clone, 'feat/bob');
  assert.equal((await run('git', ['merge-tree', '--write-tree', '--merge-base=origin/main~1', 'HEAD', 'FETCH_HEAD'], { cwd: alice.clone })).code, 1, 'a conflict');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  assert.doesNotMatch((await bob.hook('PostToolUse', { session: 'other', tool: 'Bash', toolInput: { command: 'git merge origin/main' } })).stdout, /merged? main|git merge/, 'he has merged it by now');
  for (const dev of [bob, alice]) await waitFor(async () => /merges cleanly$/m.test(await check(dev)), { what: `${dev.name} to see that nothing is left to do` });
  await w.land(alice);
  await w.land(bob);
  assert.equal(await w.onMain(), his.replace('load(tax)', 'load(tax, rate)').replace('save()', 'save(2)'));
});

test('a branch merged into the main one by git and not pushed yet: what is built on it is not in the way there, and is on any other branch (#461)', async (t) => {
  const w = await setup(t, ['alice', 'bob', 'carol', 'dave']);
  const { alice, bob, carol, dave } = w;
  await w.write(bob, FLOW, BOB);
  await w.commit(bob);
  await w.adopt(alice, FLOW, '--from', 'bob');
  await w.write(alice, FLOW, ALICE);
  await w.commit(alice);
  await w.adopt(carol, FLOW, '--from', 'alice');
  await w.write(carol, FLOW, CAROL);
  const check = async () => (await dave.coop('merge-check', FLOW)).stdout.match(/^src.*/gm).sort();
  const all = (alice, carol) => [`src/flow.ts with alice's unmerged version: ${alice}`, "src/flow.ts with bob's unmerged version: merges cleanly", `src/flow.ts with carol's unmerged version: ${carol}`];
  await git(dave.clone, 'fetch', '-q', bob.clone, 'feat/bob');
  await git(dave.clone, 'switch', '-q', 'main');
  await git(dave.clone, 'merge', '-q', '--no-ff', '--no-edit', 'FETCH_HEAD');
  assert.deepEqual(await check(), all('merges cleanly', 'merges cleanly'), '--no-ff');
  await git(dave.clone, 'reset', '-q', '--hard', 'origin/main');
  await git(dave.clone, 'merge', '-q', '--squash', 'FETCH_HEAD');
  await git(dave.clone, 'commit', '-qm', 'his work (#1)');
  assert.deepEqual(await check(), all('merges cleanly', 'merges cleanly'), '--squash');
  // Once both are squashed into main, this branch does not merge with it.
  await git(dave.clone, 'switch', '-q', '-c', 'feat/on-his');
  assert.deepEqual(await check(), all('1 conflict', '1 conflict'));
});

test('a conflict is told in full before the fetch and after it, and a commit of theirs asks for their version again only once one was told (#409)', async (t) => {
  const flow = `${FILES[FLOW]}\nexport const limits = {\n  wait: 10,\n  retries: 1,\n  size: 100,\n}\n`;
  const { alice, bob, carol, ...w } = await setup(t, ['alice', 'bob', 'carol'], { [FLOW]: flow });
  await w.write(bob, FLOW, flow.replace('load()', 'load(tax)'));
  await w.commit(bob);
  await w.write(alice, FLOW, flow.replace('save()', 'save(all)'));
  assert.match((await bob.coop('merge-check')).stdout, /merges cleanly/);
  const sent = () => readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8').split(`sent ${FLOW} `).length;
  const commit = async (...args) => {
    await git(alice.clone, ...args);
    await alice.who();
    const head = await git(alice.clone, 'rev-parse', 'HEAD');
    await waitFor(async () => head.startsWith((await bob.who()).peers.find((p) => p.user === 'alice').commits?.[0] ?? '-'), { what: "bob to see alice's commit" });
  };
  const before = sent();
  await commit('commit', '-qam', 'one');
  assert.match(await stopOf(bob, 'save()', 'save(0)'), /^coop: stop before/);
  assert.equal(sent(), before, 'the version that is here is used');

  // Alice copies his line by hand, and her text stays as it is when she merges the main that has it.
  await w.write(alice, FLOW, flow.replace('load()', 'load(tax, rate)').replace('save()', 'save(all)'));
  await waitFor(async () => /would not merge with alice's/.test(await said(bob)), { what: 'the conflict' });
  const told = sent();
  await commit('commit', '-qam', 'two');
  await waitFor(() => sent() > told, { what: 'her version to be asked for again, before any edit needs it' });
  await w.land(bob, [alice]);
  await commit('merge', '-q', '-X', 'ours', '-m', 'main', 'origin/main');
  const asked = await stopOf(bob, 'save()', 'save(1)');
  assert.ok(asked.startsWith(`${FIRST}coop: stop before editing`), asked);
  assert.match(asked, /1 conflict added[^]*save\(all\)[^]*coop adopt --all --from alice/);
  // A stop for carol's lines alone says nothing of alice's main.
  await w.write(carol, FLOW, flow.replace('size: 100', 'size: 200'));
  assert.match(await stopOf(bob, 'size: 100', 'size: 300'), /^coop: stop before editing[^]*size: 200/);
  await git(bob.clone, 'fetch', '-q', 'origin');
  // With a scan that ends while the edit is tried, that one stop is half of before the fetch.
  await waitFor(async () => !(await bob.who()).own.some((light) => light.path === FLOW), { what: 'bob to see that main has his change' });
  assert.match(await stopOf(bob, 'save()', 'save(2)'), /^coop: stop before editing[^]*1 conflict added[^]*save\(all\)[^]*coop adopt --all --from alice/);
});

test('in a shallow clone, which no fetch brings the start of an older branch, a conflict is told in full (#409)', async (t) => {
  const { alice, ...w } = await setup(t, ['alice']);
  await push(w.seed, ['commit', '-q', '--allow-empty', '-m', 'newer']);
  const clone = join(w.world.dir, 'bob');
  await git(w.world.dir, 'clone', '-q', '--depth', '1', '-c', 'user.name=bob', '-c', 'user.email=bob@example.invalid', `file://${join(w.world.dir, 'origin.git')}`, clone);
  await git(clone, 'checkout', '-q', '-b', 'feat/bob');
  const bob = (w.devs.bob = developer('bob', clone, w.relay, TOKEN, { COOP_SHARE_CODE: 'true' }));
  await bob.hook('SessionStart');
  await w.write(alice, LIST, FILES[LIST].replace('third', 'hers'));
  await waitFor(async () => (await bob.who()).peers.some((p) => p.lights.some((l) => l.path === LIST)), { what: "alice's change" });
  const stop = (await bob.hook('PreToolUse', { tool: 'Edit', file: LIST, toolInput: { old_string: 'third', new_string: 'his' } })).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(stop, /^coop: first run `git fetch --unshallow`, then `git merge origin\/main`/);
  await w.write(alice, LIST, FILES[LIST]);
  await w.write(bob, FLOW, FILES[FLOW].replace('load()', 'load(tax)'));
  await w.commit(bob);
  await w.write(alice, FLOW, FILES[FLOW].replace('load()', 'load(rate)'));
  await git(clone, 'fetch', '-q', 'origin');
  let heard = '';
  await waitFor(async () => /src\/flow\.ts as you have it now would not merge with alice's unmerged version: 1 conflict/.test((heard = await said(bob))), { what: 'the conflict' });
  assert.match((await bob.coop('merge-check', FLOW)).stdout, /1 conflict\n[^]*load\(tax\)[^]*load\(rate\)/);
  // A plain fetch was run above and changes nothing, however often: the command that co-op names has to bring that start.
  const adopt = () => bob.coop('adopt', '--all', '--from', 'alice');
  const command = /^coop: cannot find a common base with alice: git (.+) and try again\n$/.exec((await adopt()).stderr)?.[1] ?? '';
  assert.ok(heard.includes(FIRST.replace('git fetch', `git ${command}`)), heard);
  await git(clone, ...command.split(' '));
  assert.match((await adopt()).stderr, /your version of src\/flow\.ts does not merge cleanly with alice's/);
  await w.write(bob, FLOW, FILES[FLOW]);
  const { code, stderr } = await adopt();
  assert.equal(code, 0, stderr);
});

test('a fetch that does not bring the commit a teammate\'s branch starts from, as the merge commit that CI makes of a pull request, is asked for once (#1144)', async (t) => {
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
  await git(alice.clone, 'commit', '-q', '--allow-empty', '-m', 'only here');
  await git(alice.clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await w.write(alice, LIST, FILES[LIST].replace('third', 'hers'));
  await w.write(alice, FLOW, FILES[FLOW].replace('load()', 'load(rate)'));
  const edit = async (session) => (await bob.hook('PreToolUse', { session, tool: 'Edit', file: LIST, toolInput: { old_string: 'third', new_string: 'his' } })).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(await edit('one'), /^coop: first run `git fetch`, then `git merge origin\/main`/);
  await w.write(bob, FLOW, FILES[FLOW].replace('load()', 'load(tax)'));
  await w.commit(bob);
  const check = async () => (await bob.coop('merge-check', FLOW)).stdout;
  await waitFor(async () => (await check()).includes(FIRST), { what: 'the advice to fetch' });
  // Of another branch alone: that says nothing of main.
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:other');
  await git(bob.clone, 'fetch', '-q', 'origin', 'other');
  assert.ok((await check()).includes(FIRST));
  await git(bob.clone, 'fetch', '-q', 'origin');
  assert.match(await check(), /1 conflict\n/);
  assert.ok(!(await check()).includes(FIRST), await check());
  // `coop adopt` needs that commit too.
  const stop = await edit('two');
  assert.match(stop, /^coop: stop before editing[^]*alice[^]*their version is not one to build on here/);
  assert.doesNotMatch(stop, /coop adopt/);
  assert.match((await bob.coop('adopt', '--all', '--from', 'alice')).stderr, /cannot find a common base/);
});

test('work of which most lines are on their main, but not in that place, not all of it or no longer, still conflicts with what they made of it (#409)', async (t) => {
  const guard = (find, remove) => `export function find(id) {\n  const user = users.get(id)\n${find}  log(id)\n  return user.name\n}\n\nexport function remove(id) {\n  const user = users.get(id)\n${remove}  audit(id)\n  users.delete(user.id)\n}\n`;
  const [GUARD, NONE, THROW] = ['  if (!user) return null\n', '', '  if (!user) throw new Error(id)\n'];
  const steps = (lines, retries) => `export function steps() {\n  open()\n${lines}  close()\n}\n\nexport const limits = {\n  wait: 10,\n  retries: ${retries},\n  size: 100,\n}\n`;
  const sizes = (size, name) => `export const size = ${size}\n\nexport function area() {\n  return size * size\n}\n\nexport const name = '${name}'\n`;
  const [A, B, C, SEEN] = ['src/guard.ts', 'src/steps.ts', 'src/size.ts', 'src/seen.ts'];
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob'], { [A]: guard(NONE, NONE), [B]: steps('', 1), [C]: sizes(1, 'a'), [SEEN]: sizes(1, 'a') });
  await w.write(bob, A, guard(GUARD, NONE));
  await w.write(bob, B, steps('  log(id, user)\n  count(id)\n  trace(id)\n', 3));
  for (const file of [C, SEEN]) await w.write(bob, file, sizes(2, 'a'));
  await w.commit(bob);
  // Beside those lines, and all of it on main.
  await w.write(bob, B, steps('  log(id, user)\n  count(id)\n  trace(id)\n  flush(id)\n', 3));
  await w.commit(bob);
  for (const file of [C, SEEN]) await w.write(bob, file, sizes(2, 'b'));
  // The same line at another place, and his pull request as it was before he amended it.
  writeFileSync(join(w.seed, A), guard(NONE, GUARD));
  writeFileSync(join(w.seed, B), steps('  log(id, user)\n  count(id)\n  trace(id)\n  flush(id)\n', 1));
  for (const file of [C, SEEN]) writeFileSync(join(w.seed, file), sizes(2, 'a'));
  await push(w.seed, ['commit', '-qam', 'landed']);
  for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '-q', '--ff-only', 'origin/main');
  // Of one of these two, bob has seen a version of hers with his line still in it.
  await w.write(alice, SEEN, `// hers\n${sizes(2, 'a')}`);
  assert.match((await bob.coop('merge-check', SEEN)).stdout, /merges cleanly/);
  for (const file of [C, SEEN]) await w.write(alice, file, sizes(3, 'a'));
  await w.write(alice, A, guard(THROW, THROW));
  await w.write(alice, B, steps('  log(id, user)\n  measure(id)\n', 5));
  const { stdout } = await bob.coop('merge-check');
  assert.match(stdout, /src\/guard\.ts with alice's unmerged version: 1 conflict/);
  assert.match(stdout, /src\/steps\.ts with alice's unmerged version: 2 conflicts/);
  for (const file of [C, SEEN]) assert.ok(stdout.includes(`${file} with alice's unmerged version: merges cleanly`), stdout);
  // Main takes these two back.
  for (const file of [C, SEEN]) writeFileSync(join(w.seed, file), sizes(1, 'a'));
  await push(w.seed, ['commit', '-qam', 'reverted']);
  await git(bob.clone, 'fetch', '-q', 'origin');
  for (const file of [C, SEEN]) await waitFor(async () => (await bob.coop('merge-check', file)).stdout.includes(`${file} with alice's unmerged version: 1 conflict`), { what: `the conflict that main brought back in ${file}` });
});

test('a conflict that was told stands when they merge a newer main, though most of the lines are the same (#409)', async (t) => {
  const { alice, bob, ...w } = await setup(t, ['alice', 'bob']);
  const flow = (sort, save) => FILES[FLOW].replace('  save()\n', `  open()\n  read()\n  parse()\n  ${sort}()\n  ${save}()\n  save()\n`);
  await w.write(bob, FLOW, flow('bobSort', 'bobSave'));
  await w.commit(bob);
  await w.write(alice, FLOW, flow('aliceSort', 'aliceSave'));
  await w.commit(alice);
  await waitFor(async () => /would not merge with alice's/.test(await said(bob)), { what: 'the conflict' });
  writeFileSync(join(w.seed, NOTE), 'export const note = 2\n');
  await push(w.seed, ['commit', '-qam', 'another file']);
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await alice.who();
  const head = await git(alice.clone, 'rev-parse', 'HEAD');
  await waitFor(async () => head.startsWith((await bob.who()).peers[0].commits?.[0] ?? '-'), { what: "bob to see alice's merge" });
  const check = async () => (await bob.coop('merge-check', FLOW)).stdout;
  assert.match(await check(), /1 conflict\n[^]*first run `git fetch`/);
  await git(bob.clone, 'fetch', '-q', 'origin');
  await waitFor(async () => !(await check()).includes('git fetch'), { what: 'the fetch to be seen' });
  assert.match(await check(), /1 conflict\n/);
});

const [HIS_LINE, MAINS_LINE] = [['first,', 'firstOfAll,'], ['fifth,', 'fifthOfAll,']];
/** Bob changes the first of the list and main the fifth; then his branch is squashed onto it. */
const landBeside = async (w) => {
  writeFileSync(join(w.seed, LIST), FILES[LIST].replace(...MAINS_LINE));
  await push(w.seed, ['commit', '-qam', 'the fifth']);
  await w.land(w.bob);
};
const ownLights = async (dev) => (await dev.who()).own.map((light) => light.path);

test('his branch is squashed onto a main that had changed the same file: nothing of his is on the board any more, also when his co-op starts again', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(bob, LIST, FILES[LIST].replace(...HIS_LINE));
  await w.commit(bob);
  await landBeside(w);
  await waitFor(async () => !(await ownLights(bob)).length, { what: 'his file to leave the board' });
  await waitFor(async () => !(await alice.who()).peers[0].lights.length, { what: 'alice to see that' });
  await bob.stop();
  await bob.hook('SessionStart');
  assert.deepEqual(await ownLights(bob), [], 'not for a moment either');
});

test('his branch is squashed onto a main that had changed the same file: who is built on the one above is not kept for a conflict with it', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const his = FILES[LIST].replace(...HIS_LINE);
  await w.write(bob, LIST, his);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, LIST, his.replace('firstOfAll,', 'firstOfAll(),'));
  await w.commit(alice);
  await w.adopt(carol, '--all', '--from', 'alice');
  await w.write(carol, LIST, w.read(carol, LIST).replace('third,', 'thirdOfAll,'));
  await w.commit(carol);
  await landBeside(w);
  await waitFor(async () => !(await ownLights(bob)).length, { what: 'his file to leave the board' });
  assert.equal((await w.restack(alice)).status, 'done');
  let told = '';
  await waitFor(async () => /alice changed src\/list\.ts after you built on it/.test((told += await said(carol))), { what: "word of alice's restack" });
  told += (await carol.hook('Stop')).stdout;
  assert.doesNotMatch(told, /does not merge with bob's|would not merge/);
  assert.doesNotMatch((await carol.coop('merge-check', LIST)).stdout, /bob's/);
  await w.land(alice);
  assert.equal((await w.restack(carol)).status, 'done');
  await w.land(carol);
  assert.equal(await w.onMain(LIST), FILES[LIST].replace(...MAINS_LINE).replace('first,', 'firstOfAll(),').replace('third,', 'thirdOfAll,'));
});

test('what main does not have of a file keeps it on the board: what he wrote after the squash, a squash that was reverted, lines that main only moved', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { bob } = w;
  const his = FILES[LIST].replace(...HIS_LINE);
  const shows = (files, what) => waitFor(async () => `${await ownLights(bob)}` === `${files}`, { what });
  await w.write(bob, LIST, his);
  await w.commit(bob);
  await landBeside(w);
  await shows([], 'his file to leave the board');
  await w.write(bob, LIST, his.replace('third,', 'thirdOfAll,'));
  await shows([LIST], 'what he wrote since');
  writeFileSync(join(bob.clone, LIST), his);
  await shows([], 'that to be taken back');
  await push(w.seed, ['revert', '--no-edit', 'HEAD']);
  await git(bob.clone, 'fetch', '-q', 'origin');
  await shows([LIST], 'the revert');
  // He takes a line out, and main has it in another place: a merge changes nothing there, and the line stays. His change to the other file is there.
  const flow = FILES[FLOW].replace('load()', 'load(tax)');
  writeFileSync(join(bob.clone, LIST), FILES[LIST].replace('  second,\n', ''));
  writeFileSync(join(bob.clone, FLOW), flow);
  await shows([FLOW, LIST], 'both on the board');
  writeFileSync(join(w.seed, LIST), FILES[LIST].replace('  second,\n', '').replace('  fifth,\n', '  fifth,\n  second,\n'));
  writeFileSync(join(w.seed, FLOW), flow.replace('save()', 'save(1)'));
  await push(w.seed, ['commit', '-qam', 'the second goes last']);
  await git(bob.clone, 'fetch', '-q', 'origin');
  await shows([LIST], 'only the other file to leave the board');
});

test('what a commit made of a file is in a version only when the lines it added are', () => {
  assert.equal(carries(FILES[FLOW], BOB, ALICE), true);
  assert.equal(carries(FILES[FLOW], BOB, FILES[FLOW]), false);
  // Two rewrites of the same lines: both removed them, and neither has the other's.
  assert.equal(carries('one\ntwo\nthree\n', 'one\n', 'one\nmine\n'), false);
  assert.equal(carries('one\ntwo\nthree\nfour\n', 'one\nnew\n', 'one\nmine\n'), false);
  assert.equal(carries(null, BOB, ALICE), true);
  assert.equal(carries(BOB, null, null), true);
  assert.equal(carries(BOB, null, ALICE), false);
});
