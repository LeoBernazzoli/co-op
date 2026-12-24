// The record of what a branch took from a teammate stays true (#187): when git undoes it, when the branch gets
// another name, during a rebase, and when the teammate is on another branch for a moment.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GONE, isUndone, movedAway, undonePart } from '../packages/daemon/src/stack.ts';
import { git, run, waitFor } from './helpers.mjs';
import { FILES, FLOW, HELP, LIST, NOTE, setup } from './three.mjs';

const text = (...lines) => lines.map((line) => `${line}\n`).join('');
const NEW = 'src/new.ts';
const FRESH = 'export function fresh() {\n  first()\n  second()\n}\n';
const TWO = FILES[LIST].replace('first,', 'firstOfAll,').replace('fifth,', 'fifthOfAll,');
const said = async (dev) => (await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).json?.hookSpecificOutput?.additionalContext ?? '';

test('an adoption is undone when nothing of it is left and what it replaced is back', () => {
  const [fork, taken] = [text('one()', 'two()', 'three()'), text('one()', 'TWO()', 'three()', 'four()')];
  assert.equal(isUndone(fork, taken, fork), true);
  assert.equal(isUndone(fork, taken, text('zero()', 'one()', 'two()', 'three()')), true, 'and something else was done');
  assert.equal(isUndone(fork, taken, taken), false);
  assert.equal(isUndone(fork, taken, text('one()', 'TWO(more)', 'three()', 'four()')), false, 'built on');
  assert.equal(isUndone(fork, taken, null), false, 'deleted here');
  // That all of an addition was rewritten looks the same as that it was undone and written anew.
  assert.equal(isUndone(fork, text('one()', 'two()', 'added()', 'three()'), text('one()', 'two()', 'other()', 'three()')), false);
  assert.equal(isUndone(null, taken, null), true);
  assert.equal(isUndone(fork, GONE, fork), true);
});

test('what was undone of a version comes back with main, and what was moved or rewritten does not', async () => {
  const fork = text('one()', 'two()', 'three()', 'four()', 'five()', 'six()');
  const taken = fork.replace('one()', 'ONE()').replace('five()', 'FIVE()').replace('three()', 'three()\nadded()');
  const nowhere = async () => [];
  assert.deepEqual(await undonePart(fork, taken, taken.replace('ONE()', 'one()'), taken, nowhere), { text: taken, lost: false });
  assert.deepEqual(await undonePart(fork, taken, taken.replace('ONE()', 'ONE(more)'), taken, nowhere), { lost: false });
  // One place of two undone, the other undone and written anew: nothing of it stands.
  assert.deepEqual(await undonePart(fork, fork.replace('one()', 'ONE()').replace('five()', 'FIVE()'), fork.replace('five()', 'mine()'), taken, nowhere), { text: null, lost: false });
  // Next to a line of this branch: git cannot tell the two apart, so it is said.
  assert.deepEqual(await undonePart(fork, taken, taken.replace('ONE()\ntwo()', 'one()\nTWO()'), taken, nowhere), { lost: true });
  // An addition taken out while the rest stands may have been meant.
  assert.deepEqual(await undonePart(fork, taken, taken.replace('added()\n', ''), taken, nowhere), { lost: true });
  // Moved within the file, and to another one.
  const adds = fork.replace('three()', 'three()\nadded()');
  assert.deepEqual(await undonePart(fork, adds, `added()\n${fork}`, adds, nowhere), { lost: false });
  assert.deepEqual(await undonePart(fork, adds, fork.replace('six()', 'six(more)'), adds, async () => [{ before: null, now: 'added()\n' }]), { lost: true });
  assert.equal(movedAway(FRESH, null, [{ before: 'a()\n', now: `a()\n${FRESH}` }]), true);
  assert.equal(movedAway(FRESH, null, [{ before: FRESH, now: FRESH }]), false);
});

test('restack keeps what a teammate merged, however the adoption was undone', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(alice, LIST, TWO);
  await w.write(alice, NEW, FRESH);
  const g = (...args) => git(bob.clone, ...args);
  const undo = {
    reset: async () => (await g('add', '-A'), await g('reset', '-q', '--hard')),
    stash: () => g('stash', '-q', '-u'),
    checkout: async () => (await w.commit(bob), await g('checkout', 'main', '--', HELP, LIST), await g('rm', '-q', NEW), await w.commit(bob)),
    revert: async () => (await w.commit(bob), await g('revert', '--no-edit', 'HEAD')),
    recreate: async () => (await w.commit(bob), await g('checkout', '-q', 'main'), await g('branch', '-qD', 'feat/recreate'), await g('checkout', '-q', '-b', 'feat/recreate')),
    // One file of three, and one place of two in another; that one with a line of his own.
    part: async () => (await g('checkout', 'main', '--', HELP), writeFileSync(join(bob.clone, LIST), TWO.replace('firstOfAll', 'first').replace('third,', 'thirdOfBob,'))),
    // Undone, and then something else in the same file.
    edited: async () => (await g('stash', '-q', '-u'), writeFileSync(join(bob.clone, LIST), FILES[LIST].replace('third,', 'thirdOfBob,'))),
  };
  for (const [way, how] of Object.entries(undo)) {
    await g('checkout', '-q', 'main');
    await g('checkout', '-q', '-b', `feat/${way}`);
    await w.adopt(bob, '--all', '--from', 'alice');
    await how();
    writeFileSync(join(bob.clone, NOTE), `export const note = '${way}'\n`);
    await w.commit(bob);
    await bob.who();
  }
  await w.commit(alice);
  await w.land(alice);
  for (const way of Object.keys(undo)) {
    await g('checkout', '-q', `feat/${way}`);
    const result = await w.restack(bob);
    assert.equal(result.status, 'done', `${way}: ${result.error}`);
    assert.equal(w.read(bob, HELP), 'export const help = 2\n', way);
    assert.equal(w.read(bob, LIST), ['part', 'edited'].includes(way) ? TWO.replace('third,', 'thirdOfBob,') : TWO, way);
    assert.equal(w.read(bob, NEW), FRESH, way);
    assert.equal(w.read(bob, NOTE), `export const note = '${way}'\n`);
    assert.deepEqual(result.undone.map((file) => [file.path, file.kept]), [[HELP, true], [LIST, true], ...(way === 'part' ? [] : [[NEW, true]])], way);
    assert.deepEqual(await w.stack(bob), {});
  }
});

test('restack does not bring back what was deleted, moved or rewritten on purpose, and says what it cannot tell', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, NEW, FRESH);
  await w.write(alice, LIST, FILES[LIST].replace('  second,\n', '  second,\n  extra,\n').replace('  fourth,\n', '  fourth,\n  another,\n'));
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.adopt(bob, '--all', '--from', 'alice');
  rmSync(join(bob.clone, NEW));
  writeFileSync(join(bob.clone, 'src/moved.ts'), FRESH);
  const mine = w.read(bob, LIST).replace('  another,\n', '');
  writeFileSync(join(bob.clone, LIST), mine);
  writeFileSync(join(bob.clone, HELP), 'export const help = 3\n');
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  const told = await bob.coop('restack');
  assert.equal(told.code, 0, told.stderr);
  assert.match(told.stdout, /src\/list\.ts: lines of alice that are on origin\/main are not in your branch.*git diff origin\/main -- src\/list\.ts/);
  assert.equal(existsSync(join(bob.clone, NEW)), false);
  assert.equal(w.read(bob, LIST), mine);
  assert.equal(w.read(bob, HELP), 'export const help = 3\n');
});

test('restack --landed keeps a new file that is not on main', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, NEW, FRESH);
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.commit(bob);
  rmSync(join(alice.clone, NEW));
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob, '--landed')).status, 'done');
  assert.equal(w.read(bob, NEW), FRESH);
});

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

test('a file that a sparse checkout hides is not one that was deleted or undone', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(alice, HELP, 'export const help = 2\n');
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await g('sparse-checkout', 'set', '--no-cone', `/${FLOW}`);
  assert.deepEqual(await w.stack(bob), { alice: [LIST] }, 'still built on it');
  // Nor the version it has already replaced by one it lacks, nor one of hers that was never here.
  const more = TWO.replace('  third,\n', '  third,\n  extra,\n');
  await w.write(alice, LIST, more);
  for (const file of [LIST, HELP]) assert.match((await bob.coop('adopt', file, '--from', 'alice')).stderr, /outside your sparse checkout/, file);
  assert.match((await bob.coop('adopt', '--all', '--from', 'alice')).stderr, /not taken: src\/help\.ts, src\/list\.ts \(is outside your sparse/);
  assert.deepEqual(await w.stack(bob), { alice: [LIST] });
  assert.equal(await g('status', '--porcelain'), '');
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(await g('show', `HEAD:${LIST}`), more);
  assert.equal(await g('show', `HEAD:${HELP}`), 'export const help = 2\n');

  // Undone, and only then hidden.
  await g('sparse-checkout', 'disable');
  await w.write(alice, NOTE, 'export const note = 2\n');
  await w.adopt(bob, NOTE, '--from', 'alice');
  await g('stash', '-q', '-u');
  await g('sparse-checkout', 'set', '--no-cone', `/${FLOW}`);
  assert.deepEqual(await w.stack(bob), {});
});

test('a second adoption that git undid leaves the first one, and nothing of the second is lost', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  const next = TWO.replace('  third,\n', '  third,\n  extra,\n');
  const last = next.replace('  extra,\n', '  extra,\n  another,\n');
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, LIST, '--from', 'alice');
  // Also with a line of his own next to the first version.
  await w.write(bob, LIST, TWO.replace('  second,\n', '  secondOfBob,\n'));
  await w.write(bob, NOTE, "export const note = 'bob'\n");
  await w.commit(bob);
  for (const text of [next, last]) {
    await w.write(alice, LIST, text);
    await w.adopt(bob, LIST, '--from', 'alice');
  }
  assert.match(w.read(bob, LIST), /another/);
  await g('reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), ['-  second,', '+  secondOfBob,', '-export const note = 1', "+export const note = 'bob'"], 'measured from the first');
  // It can be taken again, and a stash brings the newer one back.
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.equal(w.read(bob, LIST), last.replace('  second,\n', '  secondOfBob,\n'));
  await g('stash', '-q');
  assert.equal((await w.own(bob)).length, 4);
  await g('stash', 'pop', '-q');
  assert.deepEqual((await w.own(bob)).slice(0, 2), ['-  second,', '+  secondOfBob,']);
  await g('reset', '-q', '--hard');
  await w.commit(alice);
  await w.land(alice);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, LIST), last.replace('  second,\n', '  secondOfBob,\n'));
  assert.deepEqual(await w.stack(bob), {});
});

test('who went back to the first version merged that one: what the other added in between stays theirs', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  const next = TWO.replace('  third,\n', '  thirdOfAll,\n');
  await w.write(alice, LIST, next);
  await w.adopt(bob, LIST, '--from', 'alice');
  // No scan in between: his board never says that he went back.
  await git(bob.clone, 'reset', '-q', '--hard');
  await w.land(bob);
  await w.commit(alice);
  const result = await w.restack(alice);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(alice, LIST), next);
});

test('two branches with a commit in common are merged from there, as coop merge-check does (#200)', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  // Bob goes on from a commit that alice pushed, and each adds a line next to a line of it.
  const common = FILES[LIST].replace('  second,\n', '  secondOfAll,\n').replace('  fourth,\n', '  fourthOfAll,\n');
  await w.write(alice, LIST, common);
  await w.commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:shared');
  await g('fetch', '-q');
  await g('reset', '-q', '--hard', 'origin/shared');
  const hers = common.replace('  first,\n', '  firstOfAlice,\n');
  await w.write(bob, LIST, common.replace('  fifth,\n', '  fifthOfBob,\n'));
  await w.write(alice, LIST, hers);
  await waitFor(async () => (await bob.who()).peers.find((peer) => peer.user === 'alice')?.commits?.length === 1, { what: "alice's commit on the board" });
  assert.match((await bob.coop('merge-check', LIST)).stdout, /merges cleanly/);
  // A version of the file that cannot be read is not a file that was not there.
  const blob = (await g('rev-parse', `HEAD:${LIST}`)).trim();
  const object = join(bob.clone, '.git/objects', blob.slice(0, 2), blob.slice(2));
  renameSync(object, `${object}.away`);
  assert.match((await bob.coop('adopt', LIST, '--from', 'alice')).stderr, /cannot read src\/list\.ts at [0-9a-f]{10}/);
  renameSync(`${object}.away`, object);
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.equal(w.read(bob, LIST), hers.replace('  fifth,\n', '  fifthOfBob,\n'));
  assert.deepEqual(await w.own(bob), ['-  fifth,', '+  fifthOfBob,']);
});

test('a rename in upper and lower case only is left to git, and said, where the disk has one file for both (#200)', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  if (!existsSync(join(bob.clone, 'src/HELP.ts'))) return t.skip('this disk tells the two apart');
  await git(alice.clone, 'mv', HELP, 'src/Help.ts');
  await w.write(alice, NOTE, 'export const note = 2\n');
  await waitFor(async () => (await bob.who()).peers.find((peer) => peer.user === 'alice')?.lights.length === 3, { what: 'both names on the board' });
  const said = await w.adopt(bob, '--all', '--from', 'alice');
  assert.match(said, /not taken: src\/Help\.ts \(differs from src\/help\.ts only in upper and lower case/);
  assert.match(said, /not taken: src\/help\.ts \(differs from src\/Help\.ts only/);
  assert.equal(await git(bob.clone, 'status', '--porcelain'), ` M ${NOTE}\n`);
  assert.match((await bob.coop('adopt', 'src/Help.ts', '--from', 'alice')).stderr, /src\/Help\.ts differs from src\/help\.ts only in upper and lower case/);
  // And it does come with main.
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.deepEqual((await git(bob.clone, 'ls-files', 'src')).split('\n').filter((path) => /help/i.test(path)), ['src/Help.ts']);
  assert.equal(await git(bob.clone, 'status', '--porcelain'), '');
});

test('a new file in a folder renamed in case only is left to git too (#200)', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  if (!existsSync(join(bob.clone, 'SRC'))) return t.skip('this disk tells the two apart');
  await git(alice.clone, 'mv', 'src', 'tmp');
  await git(alice.clone, 'mv', 'tmp', 'Src');
  await git(alice.clone, 'commit', '-qm', 'folder');
  mkdirSync(join(alice.clone, 'other'));
  await w.write(alice, 'other/extra.ts', 'export const extra = 1\n');
  await w.write(alice, 'Src/fresh.ts', 'export const fresh = 1\n');
  const said = await w.adopt(bob, '--all', '--from', 'alice');
  assert.match(said, /not taken: Src\/fresh\.ts \(differs from src\/fresh\.ts only in upper and lower case/);
  assert.equal(await git(bob.clone, 'status', '--porcelain', '-uall'), '?? other/extra.ts\n');
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.deepEqual((await git(bob.clone, 'ls-files')).split('\n').filter((path) => /fresh/.test(path)), ['Src/fresh.ts']);
});

test('a file of the branch that a sparse checkout hides is given as it is committed, and no new file is taken into a folder that is away', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const g = (...args) => git(bob.clone, ...args);
  await w.write(bob, HELP, 'export const help = 5\n');
  await w.commit(bob);
  await bob.who();
  await g('sparse-checkout', 'set', '--no-cone', `/${FLOW}`);
  await bob.who();
  assert.match((await alice.coop('show', HELP, '--from', 'bob', '--diff')).stdout, /help = 5/);
  await w.adopt(alice, HELP, '--from', 'bob');
  assert.equal(w.read(alice, HELP), 'export const help = 5\n');

  mkdirSync(join(carol.clone, 'lib'));
  await w.write(carol, 'lib/fresh.ts', 'export const fresh = 1\n');
  assert.match((await bob.coop('adopt', 'lib/fresh.ts', '--from', 'carol')).stderr, /lib\/fresh\.ts is outside your sparse checkout: add its folder first/);
  assert.equal(await g('status', '--porcelain', '-uall'), '');
  await g('sparse-checkout', 'add', '/lib/');
  await w.adopt(bob, 'lib/fresh.ts', '--from', 'carol');
  assert.equal(await g('status', '--porcelain', '-uall'), '?? lib/fresh.ts\n');
});

test('a file that is on main as the teammate has it is not taken, nor waited for', async (t) => {
  const w = await setup(t);
  const { alice, bob } = w;
  await w.write(alice, LIST, TWO);
  await w.commit(alice);
  await w.land(alice);
  await w.write(alice, NOTE, 'export const note = 2\n');
  await git(bob.clone, 'merge', '-q', '--ff-only', 'origin/main');
  // Her checkout has not fetched: to it, the list is still unmerged.
  await git(alice.clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  await w.write(alice, LIST, TWO);
  await waitFor(async () => (await bob.who()).peers.find((peer) => peer.user === 'alice')?.lights.some((light) => light.path === LIST), { what: 'her list on the board' });
  assert.match((await bob.coop('adopt', LIST, '--from', 'alice')).stderr, /alice has no unmerged change that can be taken/);
  await w.adopt(bob, '--all', '--from', 'alice');
  assert.deepEqual(await w.stack(bob), { alice: [NOTE] });
});
