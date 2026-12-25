// `coop restack` when a teammate's branch changed between `coop adopt` and his merge (#263): nothing comes twice, no change of
// this branch is lost, and nothing of his goes or comes back without a word.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { A, all, LATER, swap } from './restack-keeps.mjs';
import { ABOVE, MAIN, MISSING, onMain, start, THEIRS, THIRD, WITHOUT } from './restack-part.mjs';

/** Bob writes, alice takes it and goes on, bob changes his mind and is merged. */
async function story(t, hers, his) {
  const w = await start(t);
  const { alice, bob } = w;
  await w.change(bob, A, THEIRS);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, hers);
  await w.commit(alice);
  await w.change(bob, A, his);
  await w.commit(bob);
  await w.land(bob);
  return w;
}

for (const [what, hers, undone = []] of [
  ['right above his function', ABOVE],
  ['far from it', LATER],
  ['in his lines, one of which she took out', all(ABOVE, swap('audit(None)\n', '')), [{ path: A, user: 'bob', kept: false }]],
]) {
  test(`he took a line out before his merge, and she changed the file ${what}: main and her change, and nothing left to do`, async (t) => {
    const w = await story(t, hers, WITHOUT);
    const result = await w.restack(w.alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(w.read(w.alice, A), all(THEIRS, WITHOUT, hers)(MAIN));
    assert.deepEqual(result.missing, MISSING);
    // And what she took out of his lines: main has it, her branch does not.
    assert.deepEqual(result.undone, undone);
    assert.deepEqual(await w.stack(w.alice), {});
  });
}

test('the same with a third change to the file on main, and what the command says', async (t) => {
  const w = await story(t, ABOVE, WITHOUT);
  await onMain(w, A, THIRD);
  const said = await w.alice.coop('restack');
  assert.equal(said.code, 0, said.stderr);
  assert.equal(w.read(w.alice, A), all(THEIRS, WITHOUT, ABOVE, THIRD)(MAIN));
  assert.match(said.stdout, /\n {2}src\/adds\.ts {2}taken from bob: on origin\/main, but not all of it\n/);
  assert.match(said.stdout, /\norigin\/main does not have all that you took from bob: git diff HEAD\^ -- src\/adds\.ts shows what left\. .* comes with that merge\. .* before then, bob merges origin\/main into their branch first, and takes out what git puts in twice there; after that: coop adopt <files> --from bob\.\n/);
  assert.doesNotMatch(said.stdout, /by hand|only what is there/);
  assert.match(await git(w.alice.clone, 'diff', 'HEAD^', '--', A), /^-import_logging/m, 'the command it names shows what left');
});

test('all of his work is on main, where somebody took out an old line equal to one of his, and put one in equal to one that he took out: nothing is missing', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const OLD = swap('m18()\n', 'm18()\naudit(None)\n');
  await onMain(w, A, OLD);
  for (const dev of [alice, bob]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  const HIS = all(THEIRS, swap('m14()\n', ''));
  await w.change(bob, A, HIS);
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.change(alice, A, ABOVE);
  await w.commit(alice);
  await onMain(w, A, all(swap('m18()\naudit(None)\n', 'm18()\n'), swap('m22()\n', 'm22()\nm14()\n')));
  await w.land(bob);
  const result = await w.restack(alice);
  assert.deepEqual([result.status, result.missing, result.undone], ['done', [], []], result.error);
  assert.equal(w.read(alice, A), all(HIS, ABOVE, swap('m22()\n', 'm22()\nm14()\n'))(MAIN));
});

test('more files than an agent reads one by one: one sentence for the teammate, cut as other lists are', async (t) => {
  const w = await start(t);
  const { alice, bob } = w;
  const files = Array.from({ length: 22 }, (_, i) => `src/many/f${i + 10}.ts`);
  const write = (dir, how) => files.forEach((file) => writeFileSync(join(dir, file), how(MAIN)));
  for (const dir of [w.seed, alice.clone, bob.clone]) mkdirSync(join(dir, 'src/many'));
  write(w.seed, all());
  await git(w.seed, 'add', '-A');
  await onMain(w, A, LATER);
  for (const dev of [alice, bob]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  write(bob.clone, THEIRS);
  await bob.who();
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === 'bob' && peer.lights.length === files.length), { what: 'alice to see all of them' });
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.commit(alice);
  write(bob.clone, all(THEIRS, WITHOUT));
  await w.commit(bob);
  await w.land(bob);
  const said = await alice.coop('restack');
  assert.equal(said.code, 0, said.stderr);
  assert.equal(said.stdout.match(/, but not all of it\n/g)?.length, 22, said.stdout);
  assert.equal(said.stdout.match(/does not have all that you took/g).length, 1, said.stdout);
  assert.match(said.stdout, / src\/many\/f28\.ts src\/many\/f29\.ts \(and 2 more, see above\) shows what left/);
});

for (const [what, line, hers, his] of [
  ['the import', 'import_logging()', WITHOUT, all(WITHOUT, swap('m16()\n', 'm16()\nimport_logging()\n'))],
  ['a line of his function', 'items.remove()', swap('items.remove()\n', ''), all(swap('items.remove()\n', ''), swap('m16()\n', 'm16()\nitems.remove()\n'))],
]) {
  test(`she took out ${what}, and he moved it before his merge: git puts it back, and that is said`, async (t) => {
    const w = await story(t, all(hers, LATER), his);
    const result = await w.restack(w.alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.equal(w.read(w.alice, A).split(line).length, 2);
    assert.deepEqual([result.undone, result.missing], [[{ path: A, user: 'bob', kept: true }], []]);
  });
}
