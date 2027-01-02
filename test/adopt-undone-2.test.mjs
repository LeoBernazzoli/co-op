// The record of what a branch took from a teammate stays true (#187): when git undoes it, when the branch gets
// another name, during a rebase, and when the teammate is on another branch for a moment.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, run, waitFor } from './helpers.mjs';
import { FILES, FRESH, HELP, LIST, NEW, NOTE, said, setup, text, TWO } from './three.mjs';

const INSTEAD = (doing) => `If you began it yourself because a teammate's work you share is now on main, and nobody else has uncommitted changes in this folder, give it up instead (git ${doing} --abort) and run this again: coop restack brings main in without the conflicts over that work.`;

test('nothing is taken in the middle of a merge, and what was taken on a main that the branch left again takes none of its lines out', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const g = (...args) => git(bob.clone, ...args);
  const lines = Array.from({ length: 30 }, (_, i) => `line${i}()`);
  const big = (...added) => text(...lines.flatMap((line, i) => [line, ...added.filter(([at]) => at === i).map(([, what]) => what)]));
  const [ours, mains] = [[15, 'aliceAdd()'], [5, 'mainAdd()']];
  const main = async (files) => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(w.seed, path), content);
    await git(w.seed, 'add', '-A');
    await git(w.seed, 'commit', '-qm', 'main moves');
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const dev of [alice, bob, carol]) await git(dev.clone, 'fetch', '-q');
  };
  await main({ 'src/big.ts': big() });
  for (const dev of [alice, bob, carol]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await w.write(alice, 'src/big.ts', big(ours));
  await w.adopt(bob, 'src/big.ts', '--from', 'alice');
  writeFileSync(join(bob.clone, NOTE), 'export const note = 2\n');
  await w.commit(bob);
  await main({ [NOTE]: 'export const note = 3\n', 'src/big.ts': big(mains) });
  // What was taken into a file in conflict would be gone with `--abort`, and his branch still said to be built on it.
  assert.notEqual((await run('git', ['cherry-pick', 'origin/main'], { cwd: bob.clone })).code, 0);
  assert.match((await bob.coop('adopt', 'src/big.ts', '--from', 'alice')).stderr, /^coop: files of feat\/bob are in conflict, as a cherry-pick/);
  await g('cherry-pick', '--abort');
  assert.notEqual((await run('git', ['merge', 'origin/main'], { cwd: bob.clone })).code, 0);
  const underWay = "a merge into feat/bob is under way. Finish it first (git commit), then run this command again. If another session in this folder is doing it, leave it to that one, and run this once it is done";
  assert.equal((await bob.coop('adopt', 'src/big.ts', '--from', 'alice')).stderr.trim(), `coop: ${underWay}`);
  assert.equal((await bob.coop('restack')).stderr.trim(), `coop: ${underWay}. ${INSTEAD('merge')}`);
  await waitFor(async () => (await carol.who()).peers.some((p) => p.user === 'bob' && p.lights.some((l) => l.path === 'src/big.ts')), { what: "carol to see bob's src/big.ts" });
  assert.match((await carol.coop('adopt', 'src/big.ts', '--from', 'bob')).stderr, /in the middle of a merge/);
  // A merge that was made and then taken back is not seen at the time: the record is put right after it.
  await g('checkout', '--theirs', '--', NOTE);
  await w.commit(bob);
  await w.adopt(bob, 'src/big.ts', '--from', 'alice');
  await g('reset', '-q', '--hard', 'HEAD^');
  await g('checkout', 'origin/main', '--', NOTE);
  await w.commit(bob);
  assert.deepEqual((await bob.who()).own, []);
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, 'src/big.ts'), big(ours, mains));
});

test('what a teammate was given on a main that the branch left again takes none of its lines out', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const mine = FILES[LIST].replace('fifth,', 'fifthOfAlice,');
  await w.write(alice, LIST, mine);
  await w.commit(alice);
  writeFileSync(join(w.seed, LIST), FILES[LIST].replace('first,', 'firstOfMain,'));
  await git(w.seed, 'commit', '-qam', 'main moves');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q');
  await git(alice.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await alice.who();
  await w.adopt(bob, LIST, '--from', 'alice');
  await alice.who();
  await git(alice.clone, 'reset', '-q', '--hard', 'HEAD^');
  await w.commit(bob);
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await w.land(bob);
  const result = await w.restack(alice);
  if (result.status === 'done') assert.match(w.read(alice, LIST), /firstOfMain,[^]*fifthOfAlice,/);
  else assert.equal(result.status, 'conflicts', JSON.stringify(result));
});

test('of a chain, only the part that was undone is main’s again', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const [first, second] = [FILES[LIST].replace('first,', 'firstOfAll,'), TWO];
  await w.write(alice, LIST, first);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.write(bob, LIST, second);
  await w.adopt(carol, LIST, '--from', 'alice');
  await w.commit(carol);
  await w.adopt(carol, LIST, '--from', 'bob');
  // Back to alice's version, which bob's was made from.
  await git(carol.clone, 'reset', '-q', '--hard');
  await w.write(carol, NOTE, 'export const note = 3\n');
  for (const dev of [alice, bob, carol]) await w.commit(dev);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  await w.land(bob);
  assert.equal((await w.restack(carol)).status, 'done');
  assert.equal(w.read(carol, LIST), second);
});

test('while an adoption is undone the branch is not built on it, and a stash brings it back', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(alice, NEW, FRESH);
  await w.adopt(bob, '--all', '--from', 'alice');
  await git(bob.clone, 'stash', '-q', '-u');
  assert.deepEqual((await bob.who()).own, []);
  assert.deepEqual(await w.stack(bob), {});
  await waitFor(async () => !(await alice.who()).peers.find((p) => p.user === 'bob').builtOn, { what: 'alice to hear that bob builds on nobody' });
  await git(bob.clone, 'stash', 'pop', '-q');
  assert.deepEqual((await bob.who()).own, []);
  assert.deepEqual(await w.stack(bob), { alice: [HELP, NEW] });
  // Undone for good, and taken again: it is written again.
  await git(bob.clone, 'checkout', 'main', '--', HELP);
  await w.adopt(bob, HELP, '--from', 'alice');
  assert.equal(w.read(bob, HELP), 'export const help = 2\n');
});

test('a branch made from the one that adopted, or a new name for it, is built on the same; what was dropped stays dropped', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, HELP, 'export const help = 2\n');
  await g('checkout', '-q', 'main');
  await w.adopt(bob, HELP, '--from', 'alice');
  // The commit comes before anything looks at the checkout again.
  await g('checkout', '-q', '-b', 'feat/made');
  await w.commit(bob);
  assert.deepEqual(await w.stack(bob), { alice: [HELP] });
  await bob.stop();
  await g('branch', '-m', 'feat/named');
  assert.deepEqual(await w.stack(bob), { alice: [HELP] });
  assert.deepEqual((await bob.who()).own, []);
  const kept = () => JSON.parse(readFileSync(join(bob.clone, '.git/coop/stack.json'), 'utf8')).branches;
  assert.deepEqual(Object.keys(kept()).sort(), ['feat/named', 'main'], 'the old name is gone, the branch it was made from is not');
  // Back on main the file is as it was there.
  await g('checkout', '-q', 'main');
  assert.deepEqual(await w.stack(bob), {});
  await g('checkout', '-q', 'feat/named');
  await bob.coop('adopt', '--drop', '--all');
  await bob.stop();
  assert.deepEqual(await w.stack(bob), {});
});

test('a branch that is being rebased is still built on a teammate, and adopt and restack wait for the end', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.adopt(bob, HELP, '--from', 'alice');
  writeFileSync(join(bob.clone, NOTE), 'export const note = 2\n');
  await w.commit(bob);
  writeFileSync(join(w.seed, NOTE), 'export const note = 3\n');
  await git(w.seed, 'commit', '-qam', 'main moves');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await g('fetch', '-q');
  for (const backend of ['--merge', '--apply']) {
    assert.notEqual((await run('git', ['rebase', backend, 'origin/main'], { cwd: bob.clone })).code, 0);
    assert.deepEqual(await w.stack(bob), { alice: [HELP] }, backend);
    assert.equal((await bob.who()).branch, 'feat/bob');
    const underWay = 'a rebase of feat/bob is under way. Finish it first (git rebase --continue), then run this command again. If another session in this folder is doing it, leave it to that one, and run this once it is done';
    assert.equal((await bob.coop('adopt', HELP, '--from', 'alice')).stderr.trim(), `coop: ${underWay}`);
    assert.equal((await bob.coop('restack')).stderr.trim(), `coop: ${underWay}. ${INSTEAD('rebase')}`);
    await g('rebase', '--abort');
  }
  assert.deepEqual(await w.stack(bob), { alice: [HELP] });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Alice has three commits, the third in the file of the first, and bob is built on all of them. Her rebase stops at the second. */
const rebaseStops = async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const hers = FILES[LIST].replace('first,', 'firstOfAll,');
  for (const [file, content] of [[LIST, hers], [HELP, 'export const help = 2\n'], [LIST, hers.replace('fifth,', 'fifthOfAll,')]]) {
    await w.write(alice, file, content);
    await w.commit(alice);
  }
  await w.adopt(bob, '--all', '--from', 'alice');
  writeFileSync(join(w.seed, HELP), 'export const help = 3\n');
  await git(w.seed, 'commit', '-qam', 'main moves');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  return {
    ...w,
    stop: async () => {
      await git(alice.clone, 'fetch', '-q');
      assert.notEqual((await run('git', ['rebase', 'origin/main'], { cwd: alice.clone })).code, 0);
      assert.equal(w.read(alice, LIST), hers);
      await alice.who();
      await waitFor(async () => (await bob.who()).peers.some((p) => p.branch.startsWith('detached@')), { what: 'her rebase on his board' });
    },
    end: async () => {
      writeFileSync(join(alice.clone, HELP), 'export const help = 4\n');
      await git(alice.clone, 'add', HELP);
      await git(alice.clone, '-c', 'core.editor=true', 'rebase', '--continue');
      await alice.who();
      await waitFor(async () => (await bob.who()).peers.some((p) => p.branch === 'feat/alice'), { what: 'the end of it on his board' });
    },
  };
};

test('a rebase that stops before the commit that a teammate built on: what it has still to bring is not taken for taken out', async (t) => {
  const w = await rebaseStops(t);
  const { alice, bob } = w;
  await w.write(bob, LIST, w.read(bob, LIST).replace('fifthOfAll,', 'fifthOfAll(),'));
  await w.commit(bob);
  await w.stop();
  const waits = /alice is in the middle of a rebase, and a part of that file is not there yet/;
  assert.match((await bob.coop('merge-check', LIST)).stdout, waits);
  assert.match((await alice.coop('merge-check', LIST)).stdout, /not all there yet: first finish the rebase/);
  assert.match((await bob.coop('adopt', LIST, '--from', 'alice')).stderr, waits);
  assert.notEqual((await bob.hook('Stop')).json?.decision, 'block');
  for (const dev of [alice, bob]) assert.doesNotMatch(await said(dev), /would not merge|no longer merges/, dev.name);
  const edit = { old_string: '  third,', new_string: '  thirdOfAll,' };
  assert.doesNotMatch((await alice.hook('PreToolUse', { tool: 'Edit', file: LIST, toolInput: edit })).stdout, /does not merge|would not merge/);
  await w.end();
  await waitFor(async () => / merges cleanly/.test((await bob.coop('merge-check', LIST)).stdout), { what: 'her whole version' });
});

test('a conflict that she made during a rebase is told once it ends, also when the last commit changes nothing any more', async (t) => {
  const w = await rebaseStops(t);
  const { alice, bob } = w;
  await w.write(bob, LIST, w.read(bob, LIST).replace('  second,', '  second(),'));
  await w.commit(bob);
  await w.stop();
  writeFileSync(join(alice.clone, LIST), w.read(alice, LIST).replace('fifth,', 'fifthOfAll,').replace('  second,', '  secondOfAll,'));
  await git(alice.clone, 'add', LIST);
  await said(alice); // seen now: when the rebase ends, the file stays as it is
  await sleep(1_000);
  await w.end();
  let told = '';
  await waitFor(async () => /src\/list\.ts as you have it now would not merge with bob's/.test((told += await said(alice))), { what: 'word of the conflict' });
});

test('a teammate on another branch for a moment: the work is not called gone, and a conflict is not told again', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const at = (branch) => waitFor(async () => (await alice.who()) && (await bob.who()).peers.some((p) => p.user === 'alice' && p.branch === branch && p.lights.length === (branch === 'main' ? 0 : 2)), { what: `bob to see alice on ${branch}` });
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(alice, NOTE, 'export const note = 2\n');
  await w.adopt(bob, HELP, '--from', 'alice');
  await w.write(bob, NOTE, 'export const note = 3\n');
  await w.commit(alice);
  // The write above said that note.ts does not merge.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await said(bob);
  let heard = '';
  for (let i = 0; i < 2; i++) {
    await git(alice.clone, 'checkout', '-q', 'main');
    await at('main');
    if (!i) await waitFor(async () => /another branch now than the one your src\/help\.ts is built on/.test((heard += await said(bob))), { what: 'that she is on another branch' });
    await git(alice.clone, 'checkout', '-q', 'feat/alice');
    await at('feat/alice');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    heard += await said(bob);
  }
  assert.equal(heard.match(/another branch now/g).length, 1);
  assert.doesNotMatch(heard, /no longer has|--drop|note\.ts/);
  // Dropped on that very branch, it is said.
  await git(alice.clone, 'reset', '-q', '--hard', 'main');
  await alice.who();
  await waitFor(async () => /no longer has unmerged changes to src\/help\.ts/.test(await said(bob)), { what: 'that it is gone' });
});

test('a file taken from another branch of the same teammate stays, and is named with that branch (#387)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const start = FILES[LIST];
  const all = () => bob.coop('adopt', '--all', '--from', 'alice');
  await w.write(alice, LIST, TWO);
  await w.commit(alice);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);

  // Another name of the same branch, and a newer version on it.
  await git(alice.clone, 'branch', '-m', 'feat/first');
  await w.write(alice, LIST, TWO.replace('fifthOfAll', 'lastOfAll'));
  await w.write(alice, NOTE, 'export const note = 2\n');
  await w.commit(alice);
  assert.equal((await all()).code, 0);
  assert.equal(w.read(bob, LIST), TWO.replace('fifthOfAll', 'lastOfAll'));
  await w.commit(bob);

  await git(alice.clone, 'checkout', '-q', '-b', 'feat/other', 'origin/main');
  await w.write(alice, LIST, start.replace('third,', 'thirdOfAll,'));
  await w.write(alice, HELP, 'export const help = 2\n');
  const { code, stdout, stderr } = await all();
  assert.equal(code, 0, stderr);
  assert.match(stdout, /not taken: src\/list\.ts \(is here from another branch of theirs, .*once that work is on main and you ran coop restack, take it again\. If they gave it up, or that branch was merged without it, run coop adopt --drop <file> first\)/);
  assert.equal(w.read(bob, LIST), TWO.replace('fifthOfAll', 'lastOfAll'));
  assert.equal(w.read(bob, HELP), 'export const help = 2\n');
  const stack = (await bob.coop('stack')).stdout;
  assert.match(stack, /their branch feat\/other, online/);
  assert.match(stack, /src\/list\.ts +taken moments ago from their branch feat\/first, as they had it/);
  assert.match(stack, /src\/help\.ts +taken moments ago, as they had it/);

  // Nor by its name, unless it is made bob's own first: then it has the work of both.
  assert.match((await bob.coop('adopt', LIST, '--from', 'alice')).stderr, /src\/list\.ts is here from another branch of theirs/);
  await bob.coop('adopt', '--drop', LIST);
  assert.equal((await bob.coop('adopt', LIST, '--from', 'alice')).code, 0);
  assert.equal(w.read(bob, LIST), TWO.replace('fifthOfAll', 'lastOfAll').replace('third,', 'thirdOfAll,'));
});

const ANOTHER = /src\/list\.ts is here from another branch of theirs/;

/** bob builds on alice's list; she reworks all of it, and changes another file, in two commits. */
async function reworked(t, env) {
  const w = await setup(t, ['alice', 'bob'], FILES, env);
  const { alice, bob } = w;
  await w.write(alice, LIST, TWO);
  await w.commit(alice);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await w.write(alice, LIST, TWO.replace('firstOfAll', 'firstOfEach'));
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.commit(alice);
  const list = TWO.replaceAll('OfAll', 'OfEach');
  await w.write(alice, LIST, list);
  await w.commit(alice);
  const on = (branch) => waitFor(async () => (await alice.who()) && (await bob.who()).peers.some((p) => p.branch === branch && p.lights.some((l) => l.path === LIST)), { what: `bob to see alice's list on ${branch}` });
  return { ...w, list, on, g: (...args) => git(alice.clone, ...args) };
}

test('a branch squashed onto a new one after a rework is the same work, also when its owner was away and deleted it (#399)', async (t) => {
  const { alice, bob, g, on, list, ...w } = await reworked(t);
  await alice.stop();
  // main has moved, in that file too.
  writeFileSync(join(w.seed, LIST), FILES[LIST].replace('third,', 'third,\n  ofMain,'));
  await git(w.seed, 'commit', '-qam', 'main moves');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [alice, bob]) await git(dev.clone, 'fetch', '-q');
  await g('checkout', '-q', '-b', 'feat/squashed', 'origin/main');
  await g('merge', '-q', '--squash', 'feat/alice');
  await w.commit(alice);
  await g('branch', '-q', '-D', 'feat/alice');
  await on('feat/squashed');
  // Where git is slow her answer can come too late: she is asked again once it is there, or after half a minute.
  const { stdout } = await waitFor(async () => {
    const result = await bob.coop('adopt', LIST, '--from', 'alice');
    if (result.code) assert.match(result.stderr, /not answering/);
    return !result.code && result;
  }, { timeoutMs: 40_000, what: 'bob to take the rework' });
  assert.match(stdout, /their branch feat\/squashed/);
  assert.match(w.read(bob, LIST), /firstOfEach,[^]*fifthOfEach,/);
  await w.commit(bob);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, LIST), list.replace('third,', 'third,\n  ofMain,'));
});

test('after a rework, a branch with other work, or with a part of that one, is another one: what was taken stays (#360, #399)', async (t) => {
  const { alice, bob, g, on, ...w } = await reworked(t);
  const stays = async (branch) => {
    await on(branch);
    await waitFor(async () => {
      const { code, stderr } = await bob.coop('adopt', LIST, '--from', 'alice');
      assert.equal(code, 1, branch);
      return ANOTHER.test(stderr);
    }, { timeoutMs: 40_000, what: `bob to be told of ${branch}` });
    assert.equal(w.read(bob, LIST), TWO, branch);
  };
  await g('checkout', '-q', '-b', 'feat/other', 'origin/main');
  await w.write(alice, LIST, FILES[LIST].replace('third,', 'thirdOfAll,'));
  await w.commit(alice);
  await stays('feat/other');
  await g('checkout', '-q', '-b', 'feat/part', 'origin/main');
  await g('merge', '-q', '--squash', 'feat/alice');
  await g('checkout', 'origin/main', '--', HELP);
  await w.commit(alice);
  await stays('feat/part');
});

test('a teammate who is on another branch since the last look at their checkout is not taken for being on the old one (#399)', { skip: process.platform === 'win32' && 'the stand-in for git is a shell script' }, async (t) => {
  // While `diff` is there, a look at alice's checkout waits after it read the branch; while `status` is, before.
  const bin = mkdtempSync(join(tmpdir(), 'coop-git-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const [diff, status, waits] = ['diff', 'status', 'waits'].map((name) => join(bin, name));
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" diff "*) while [ -e '${diff}' ]; do : > '${waits}'; sleep 0.05; done;; *" status "*) while [ -e '${status}' ]; do : > '${waits}'; sleep 0.05; done;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  const { alice, bob, g, on, ...w } = await reworked(t, { alice: { PATH: `${bin}:${process.env.PATH}` }, bob: { COOP_CODE_TIMEOUT_MS: '1000' } });
  await on('feat/alice');
  const hers = async () => (await bob.who()).peers[0];
  const before = await hers();
  writeFileSync(diff, '');
  writeFileSync(join(alice.clone, NOTE), 'export const note = 2\n');
  const look = alice.who();
  await waitFor(() => existsSync(waits), { what: 'the look that waits' });
  await g('checkout', '-q', '-b', 'feat/other', 'origin/main');
  writeFileSync(join(alice.clone, LIST), FILES[LIST].replace('third,', 'thirdOfAll,'));
  await w.commit(alice);
  writeFileSync(status, '');
  rmSync(waits);
  rmSync(diff);
  // That look had the files of one branch and the name of the other: nobody hears of it, and the next one waits.
  await waitFor(() => existsSync(waits), { what: 'the look after it' });
  assert.deepEqual([(await hers()).branch, (await hers()).lights], ['feat/alice', before.lights]);
  assert.equal((await bob.coop('adopt', LIST, '--from', 'alice')).code, 1);
  assert.equal(w.read(bob, LIST), TWO);
  rmSync(status);
  await look;
  await on('feat/other');
  await waitFor(async () => ANOTHER.test((await bob.coop('adopt', LIST, '--from', 'alice')).stderr), { what: 'bob to be told of the other branch' });
  assert.equal(w.read(bob, LIST), TWO);
});

test('a file that is the same on the branch a teammate goes to is asked about again before it is taken (#399)', async (t) => {
  const { alice, bob, g, on, ...w } = await reworked(t);
  await on('feat/alice');
  // Heard with her version, which is of the branch he built on.
  await waitFor(async () => /alice changed src\/list\.ts after you built on it/.test(await said(bob)), { what: 'bob to hear of the rework' });
  // A branch with her list and not the rest, made without a file being written.
  await g('read-tree', 'origin/main');
  await g('add', LIST);
  const part = (await g('commit-tree', (await g('write-tree')).trim(), '-p', 'origin/main', '-m', 'part')).trim();
  await g('read-tree', 'HEAD');
  await g('branch', 'feat/part', part);
  await g('checkout', '-q', 'feat/part');
  await on('feat/part');
  assert.match((await bob.coop('adopt', LIST, '--from', 'alice')).stderr, ANOTHER);
  assert.equal(w.read(bob, LIST), TWO);
});

test('a lock file is left out with a manifest that was taken from another branch of the same teammate (#387)', async (t) => {
  const [MANIFEST, LOCK] = ['package.json', 'package-lock.json'];
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  const app = (...names) => ({ name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((name) => [name, '1.0.0'])) });
  const lock = (...names) => json({ name: 'app', version: '1.0.0', lockfileVersion: 3, packages: { '': app(...names), ...Object.fromEntries(names.map((name) => [`node_modules/${name}`, { version: '1.0.0' }])) } });
  const w = await setup(t, ['alice', 'bob'], { ...FILES, [MANIFEST]: json(app('ant', 'zebra')), [LOCK]: lock('ant', 'zebra') });
  const { alice, bob } = w;
  const adds = async (name) => {
    await w.write(alice, MANIFEST, json(app('ant', name, 'zebra')));
    await w.write(alice, LOCK, lock('ant', name, 'zebra'));
    await w.commit(alice);
  };
  await adds('bee');
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);
  await git(alice.clone, 'checkout', '-q', '-b', 'feat/other', 'origin/main');
  await adds('cat');
  await w.write(alice, HELP, 'export const help = 2\n');
  const { code, stdout, stderr } = await bob.coop('adopt', '--all', '--from', 'alice');
  assert.equal(code, 0, stderr);
  assert.match(stdout, /not taken: package-lock\.json \(goes with package\.json, which is here from another branch of theirs: .*take both again\. .* run coop adopt --drop package\.json package-lock\.json first\)/);
  assert.match(stdout, /not taken: package\.json \(is here from another branch of theirs/);
  assert.deepEqual([w.read(bob, MANIFEST), w.read(bob, LOCK), w.read(bob, HELP)], [json(app('ant', 'bee', 'zebra')), lock('ant', 'bee', 'zebra'), 'export const help = 2\n']);
});
