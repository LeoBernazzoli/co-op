// The record of what a branch took from a teammate stays true (#187): when git undoes it, when the branch gets
// another name, during a rebase, and when the teammate is on another branch for a moment.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, run, waitFor } from './helpers.mjs';
import { FILES, FRESH, HELP, LIST, NEW, NOTE, said, setup, text, TWO } from './three.mjs';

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
  assert.notEqual((await run('git', ['merge', 'origin/main'], { cwd: bob.clone })).code, 0);
  for (const command of [['adopt', 'src/big.ts', '--from', 'alice'], ['restack']]) assert.match((await bob.coop(...command)).stderr, /a merge into feat\/bob is under way/);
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
    for (const command of [['adopt', HELP, '--from', 'alice'], ['restack']]) assert.match((await bob.coop(...command)).stderr, /a rebase of feat\/bob is under way/);
    await g('rebase', '--abort');
  }
  assert.deepEqual(await w.stack(bob), { alice: [HELP] });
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
  assert.match(stdout, /not taken: src\/list\.ts \(is here from another branch of theirs, .*once that branch is on main and you ran coop restack, take it again\. If they gave that branch up, or it was merged without that work, run coop adopt --drop <file> first\)/);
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

test('a branch squashed onto a new one is the same work, reworked before that and deleted after it; one with only what came later is not (#399)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const start = FILES[LIST];
  const g = (...args) => git(alice.clone, ...args);
  await w.write(alice, LIST, TWO);
  await w.commit(alice);
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);

  const reworked = TWO.replaceAll('OfAll', 'OfEach');
  await w.write(alice, LIST, reworked);
  await w.commit(alice);
  await g('checkout', '-q', '-b', 'feat/squashed', 'origin/main');
  await g('merge', '-q', '--squash', 'feat/alice');
  await w.commit(alice);
  await g('branch', '-q', '-D', 'feat/alice');
  await alice.who();
  assert.doesNotMatch((await bob.coop('adopt', '--all', '--from', 'alice')).stdout, /not taken/);
  assert.equal(w.read(bob, LIST), reworked);
  await w.commit(bob);

  // Most of what she wrote there goes to a branch of its own, and what bob took stays behind.
  const more = (list) => list.replace('third,', 'third,\n  a1,\n  b2,\n  c3,\n  d4,\n  e5,\n  f6,');
  await w.write(alice, LIST, more(reworked));
  await w.commit(alice);
  await g('checkout', '-q', '-b', 'feat/rest', 'origin/main');
  await w.write(alice, LIST, more(start));
  await alice.who();
  assert.match((await bob.coop('adopt', LIST, '--from', 'alice')).stderr, /src\/list\.ts is here from another branch of theirs/);
  assert.equal(w.read(bob, LIST), reworked);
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
