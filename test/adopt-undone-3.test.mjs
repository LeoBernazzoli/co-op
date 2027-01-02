// The record of what a branch took from a teammate stays true (#187): when git undoes it, when the branch gets
// another name, during a rebase, and when the teammate is on another branch for a moment.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { FILES, FLOW, HELP, LIST, NOTE, said, setup, text, TWO } from './three.mjs';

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
  assert.match((await bob.coop('adopt', '--all', '--from', 'alice')).stderr, /can be taken\n  not taken: src\/help\.ts, src\/list\.ts \(is outside your sparse/);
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

test('git took a deletion back and he goes on in the file: only his line is his, and it conflicts with the deletion (#283)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  const mine = (from) => from.replace('  third,\n', '  thirdOfBob,\n');
  const HIS = ['-  third,', '+  thirdOfBob,'];
  const deletes = async () => {
    rmSync(join(alice.clone, LIST), { force: true });
    await alice.who();
    await waitFor(async () => (await bob.who()).peers[0].lights.some((light) => light.path === LIST), { what: 'the deletion on the board' });
    await w.adopt(bob, LIST, '--from', 'alice');
    assert.equal(existsSync(join(bob.clone, LIST)), false);
  };
  await deletes();
  await g('add', '-A');
  await g('reset', '-q', '--hard');
  await w.write(bob, LIST, mine(FILES[LIST]));
  assert.deepEqual(await w.own(bob), HIS);
  // As git says of the two.
  assert.match((await bob.coop('merge-check')).stdout, /src\/list\.ts with alice's unmerged version: conflict, alice deleted the file and you changed it/);

  // Taken again on top of his change, as the stop tells him to: it stays beside the deletion, all his, and there is no conflict any more.
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.deepEqual(await w.own(bob), mine(FILES[LIST]).trimEnd().split('\n').map((line) => `+${line}`));
  assert.match((await bob.coop('merge-check')).stdout, /src\/list\.ts with alice's unmerged version: merges cleanly/);
  // Taken twice while the file is away, and back.
  await g('checkout', '-q', 'HEAD', '--', LIST);
  await deletes();
  await w.adopt(bob, LIST, '--from', 'alice');
  await g('checkout', '-q', 'HEAD', '--', LIST);
  await w.write(bob, LIST, mine(FILES[LIST]));
  assert.deepEqual(await w.own(bob), HIS);

  // A new file under the same name is all his, and so is what he brings back of an older commit of his own.
  const other = 'export function other() {\n  one()\n  two()\n}\n';
  await w.write(bob, LIST, other);
  assert.deepEqual(await w.own(bob), other.trimEnd().split('\n').map((line) => `+${line}`));
  await w.write(bob, LIST, mine(FILES[LIST]));
  await w.commit(bob);
  await g('rm', '-q', LIST);
  await w.commit(bob);
  assert.deepEqual(await w.own(bob), []);
  await g('checkout', '-q', 'HEAD~1', '--', LIST);
  assert.deepEqual(await w.own(bob), HIS);
  // The same by hand, before git knows the file: named as a new one, and not shown as deleted.
  await g('rm', '-q', '-f', LIST);
  await w.write(bob, LIST, mine(FILES[LIST]));
  const { stdout } = await bob.coop('diff');
  assert.doesNotMatch(stdout, /deleted file/);
  assert.match(stdout, /New files of yours[^\n]*\n {2}src\/list\.ts/);
  // So is another one, once the deletion is committed (#517).
  await w.write(bob, LIST, other);
  assert.match((await bob.coop('diff')).stdout, /New files of yours[^\n]*\n {2}src\/list\.ts/);

  // With a version of hers in his last commit it is measured from that one, and from main where he goes back to main's.
  await g('checkout', '-q', '-f', '-b', 'feat/second', 'main');
  const hers = FILES[LIST].replace('  second,\n', '  second,\n  extra,\n');
  await w.write(alice, LIST, hers);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await deletes();
  await g('checkout', 'main', '--', LIST);
  await w.write(bob, LIST, mine(FILES[LIST]));
  assert.deepEqual(await w.own(bob), HIS);
  await g('reset', '-q', '--hard');
  await bob.who();
  await w.write(bob, LIST, mine(hers));
  assert.deepEqual(await w.own(bob), HIS);
  // Also when he then takes the only line of hers out.
  await w.write(bob, LIST, mine(FILES[LIST]));
  assert.deepEqual(await w.own(bob), ['-  extra,', ...HIS]);
  // Once the deletion is on main, restack says what a plain merge says.
  await w.write(bob, LIST, mine(hers));
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  assert.deepEqual((await w.restack(bob)).conflicts, [{ path: LIST, count: 1, deleted: 'there' }]);
});

test('two who both undid their change to build on the other are told to make it again (#525)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, LIST, FILES[LIST].replace('third', 'thirdOfAlice'));
  await w.write(bob, LIST, FILES[LIST].replace('third', 'thirdOfBob'));
  for (const dev of [alice, bob]) {
    writeFileSync(join(dev.clone, LIST), FILES[LIST]);
    await dev.hook('PostToolUse', { tool: 'Write', file: LIST, toolInput: { content: FILES[LIST] } });
  }
  for (const dev of [alice, bob]) await waitFor(async () => (await dev.who()).peers.every((peer) => !peer.lights.length), { what: 'both changes off the board' });
  const again = 'If you undid a change of yours to build on theirs, and it is still missing, make it again.';
  for (const [dev, other] of [[alice, 'bob'], [bob, 'alice']]) {
    for (const [file, what] of [['--all', 'that can be taken'], [LIST, `to ${LIST}`]]) {
      assert.equal((await dev.coop('adopt', file, '--from', other)).stderr.trim(), `coop: ${other} has no unmerged change ${what}. ${again}`);
    }
  }
  // Or one was quicker, and has the change that the other undid.
  await w.write(alice, LIST, TWO);
  await w.adopt(bob, '--all', '--from', 'alice');
  assert.equal((await alice.coop('adopt', '--all', '--from', 'bob')).stderr.trim(), `coop: bob's branch is built on your unmerged work, so yours goes first: it cannot be built on a teammate's at the same time. ${again}`);
});

test('two who both undid their change and made it again at the same moment are told the way out once more, and no refusal leaves a change undone (#624)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const both = [[alice, 'bob'], [bob, 'alice']];
  const make = ({ name }) => FILES[LIST].replace('third', `thirdOf${name}`);
  const save = async (dev, content) => {
    writeFileSync(join(dev.clone, LIST), content);
    return (await dev.hook('PostToolUse', { tool: 'Write', file: LIST, toolInput: { content } })).json?.hookSpecificOutput?.additionalContext ?? '';
  };
  const again = 'If you undid a change of yours to build on theirs, and it is still missing, make it again.';
  const refused = async (dev, other, why) => assert.equal((await dev.coop('adopt', '--all', '--from', other)).stderr.trim().split('\n')[0], `coop: ${other}${why}. ${again}`);
  for (const round of [1, 2]) {
    const first = await Promise.all(both.map(([dev]) => save(dev, make(dev))));
    for (const [i, [dev, other]] of both.entries()) {
      let heard = first[i];
      await waitFor(async () => (heard += await said(dev)).includes(`would not merge with ${other}'s unmerged version`), { what: `${dev.name} to hear of it, round ${round}` });
      assert.ok(heard.includes(`undo your change to those lines, run \`coop adopt --all --from ${other}\`, then make it again inside theirs`), `round ${round}, ${dev.name}: ${heard}`);
    }
    for (const [dev] of both) await save(dev, FILES[LIST]);
    for (const [dev] of both) await waitFor(async () => (await dev.who()).peers.every((peer) => !peer.lights.length), { what: 'both changes off the board' });
    for (const [dev, other] of both) await refused(dev, other, ' has no unmerged change that can be taken');
  }

  // Undone, and not yet off the board: nothing was given, so he can build on her as soon as she has made hers again.
  await w.write(bob, LIST, make(bob));
  writeFileSync(join(bob.clone, LIST), FILES[LIST]);
  await refused(alice, 'bob', ' has no unmerged change that can be taken');
  await w.write(alice, LIST, make(alice));
  await w.adopt(bob, '--all', '--from', 'alice');
  assert.equal(w.read(bob, LIST), make(alice));

  // The other one is away again, or this one is.
  await bob.stop();
  await waitFor(async () => (await alice.who()).peers.every((peer) => !peer.online), { what: 'bob to be offline' });
  await refused(alice, 'bob', "'s checkout is offline");
  await w.relay.stop();
  await waitFor(async () => !(await alice.who()).connected, { what: 'alice to be offline' });
  assert.equal((await alice.coop('adopt', '--all', '--from', 'bob')).stderr.trim(), `coop: not connected to the relay (coop status says why). ${again}`);
});

test('a conflict that ended while the change was undone here too is told again when both make theirs again, and one that did not end is not', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const make = ({ name }) => FILES[LIST].replace('third', `thirdOf${name}`);
  /** Undone by a command: no hook tries the file. The other one's co-op looks at its own files before that, and not again once it is gone. */
  const undo = async (dev, other) => {
    let undone = false;
    await waitFor(async () => {
      const { peers } = await other.who();
      if (undone) return peers.every((peer) => !peer.lights.length);
      undone = true;
      writeFileSync(join(dev.clone, LIST), FILES[LIST]);
      await dev.who();
    }, { what: `${dev.name}'s change off the board` });
  };
  // His is back on the board before hers, and his agent makes no call until both are: nothing has told it what happened in between.
  const again = async () => {
    writeFileSync(join(bob.clone, LIST), make(bob));
    await bob.who();
    await w.write(alice, LIST, make(alice));
    await waitFor(async () => /src\/list\.ts as you have it now would not merge with alice's/.test(await said(bob)), { what: 'bob to hear of it' });
  };
  await again();
  // When he undid his last, word that hers went still waited for him, and the new conflict takes its place. When he undid his first, there was no such word.
  for (const [first, second] of [[alice, bob], [bob, alice]]) {
    await undo(first, second);
    await undo(second, first);
    await again();
  }

  // His is not undone while another branch is checked out, or in the middle of a rebase: what he heard of it holds.
  const g = (...args) => git(bob.clone, ...args);
  const silent = async () => {
    assert.equal((await bob.hook('Stop')).json, null);
    assert.match((await bob.coop('merge-check', LIST)).stdout, /src\/list\.ts with alice's unmerged version: 1 conflict/);
  };
  await g('commit', '-q', '--allow-empty', '-m', 'empty');
  await w.commit(bob);
  for (const [leave, back] of [
    [() => g('checkout', '-q', 'main'), () => g('checkout', '-q', 'feat/bob')],
    [() => assert.rejects(g('rebase', '-q', '--force-rebase', '--keep-empty', '--exec', 'false', 'main')), () => g('rebase', '--abort')],
  ]) {
    await leave();
    assert.equal(w.read(bob, LIST), FILES[LIST]);
    await bob.who();
    await undo(alice, bob);
    await w.write(alice, LIST, make(alice));
    await back();
    await silent();
  }
  // Nor while it is in a stash and hers stands, whatever he hears of on another branch.
  await g('reset', '-q', 'HEAD~1');
  await g('stash', '-q');
  await bob.who();
  await g('checkout', '-q', '-b', 'feat/other');
  await w.write(bob, LIST, FILES[LIST].replace('third', 'thirdOfBoth'));
  await said(bob);
  await w.commit(bob);
  await g('checkout', '-q', 'feat/bob');
  await g('stash', 'pop', '-q');
  await silent();
});

test('an edit made again after a coop adopt that found nothing to take is a first try: stopped where it conflicts, and at most three times (#639)', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  const make = ({ name }) => FILES[LIST].replace('third', `thirdOf${name}`);
  const undo = async (dev) => {
    writeFileSync(join(dev.clone, LIST), FILES[LIST]);
    await dev.hook('PostToolUse', { tool: 'Write', file: LIST, toolInput: { content: FILES[LIST] } });
    await waitFor(async () => (await alice.who()).peers.find((peer) => peer.user === dev.name).lights.length === 0, { what: `${dev.name}'s change off the board` });
  };
  /** Whose version the stop of alice's edit says to build on; undefined when it goes through. */
  const stop = async () => /coop adopt --all --from (\w+)/.exec((await alice.hook('PreToolUse', { tool: 'Write', file: LIST, toolInput: { content: make(alice) } })).json?.hookSpecificOutput?.permissionDecisionReason)?.[1];
  const nothing = async (from) => assert.match((await alice.coop('adopt', '--all', '--from', from)).stderr, new RegExp(`^coop: ${from} has no unmerged change that can be taken\\. If you undid a change`));

  for (const round of [1, 2, 3]) {
    await w.write(bob, LIST, make(bob));
    assert.equal(await stop(), 'bob', `round ${round}`);
    // The same edit sent again, without asking for his version: she has a reason.
    assert.equal(await stop(), undefined, `round ${round}, second try`);
    await undo(bob);
    await nothing('bob');
  }
  await w.write(bob, LIST, make(bob));
  assert.equal(await stop(), undefined, 'never a fourth time');

  // The first one gave way, and it conflicts with another's by now, whose version can be taken.
  await undo(bob);
  await nothing('bob');
  await w.write(carol, LIST, make(carol));
  assert.equal(await stop(), 'carol');

  // She cannot be reached: nothing to build on, so the second try goes through, also when she is back.
  await carol.stop();
  await waitFor(async () => (await alice.who()).peers.every((peer) => peer.user !== 'carol' || !peer.online), { what: 'carol to be offline' });
  assert.match((await alice.coop('adopt', '--all', '--from', 'carol')).stderr, /carol's checkout is offline/);
  assert.equal(await stop(), undefined);
  await carol.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === 'carol' && peer.online && peer.lights.length), { what: 'carol to be back' });
  assert.equal(await stop(), undefined);
});

test('a deletion that was taken, and that she took back: restack says that this branch still deletes the file, not that it waits (#589)', async (t) => {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(alice, HELP, 'export const help = 2\n');
  rmSync(join(alice.clone, NOTE));
  await alice.who(); // no hook told her co-op: by itself it looks every 20 seconds
  for (const dev of [bob, carol]) await waitFor(async () => (await dev.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === NOTE)), { what: "alice's deletion" });
  for (const dev of [bob, carol]) {
    await w.adopt(dev, '--all', '--from', 'alice');
    assert.equal(existsSync(join(dev.clone, NOTE)), false);
    await w.commit(dev);
  }
  // The other file comes to main before the deletion, which is on her branch: that one is still to come.
  await git(alice.clone, 'commit', '-qm', 'help', '--', HELP);
  await w.land(alice);
  const early = (await bob.coop('restack')).stdout;
  assert.match(early, /1 file still waits for the other branch\./);
  assert.doesNotMatch(early, /Landing your branch deletes/);
  await git(alice.clone, 'checkout', '-q', '--', NOTE);
  await alice.who();
  await waitFor(async () => !(await carol.who()).peers.some((p) => p.user === 'alice' && p.lights.some((l) => l.path === NOTE)), { what: 'alice to have the file again' });
  const { stdout } = await carol.coop('restack');
  assert.doesNotMatch(stdout, /still wait/);
  const keep = /Landing your branch deletes src\/note\.ts on origin\/main\. .* from alice, .*: git (checkout \S+ -- src\/note\.ts) && git commit -m "keep what origin\/main has"/.exec(stdout);
  assert.ok(keep, stdout);
  assert.deepEqual(await w.stack(carol), {});
  // The way out, as it is printed.
  await git(carol.clone, ...keep[1].split(' '));
  await git(carol.clone, 'commit', '-qm', 'keep');
  assert.equal(await git(carol.clone, 'diff', 'origin/main', 'HEAD'), '');
});

for (const again of ['a newer version', 'the same version']) test(`${again} taken after a revert, and undone by git reset --hard: coop diff shows the same as before it, and no line of hers as deleted here (#911)`, async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  const HERS = FILES[LIST].replace('  third,\n', '  third,\n  hers,\n  alsoHers,\n');
  await w.write(alice, LIST, HERS);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  const taken = (await g('rev-parse', 'HEAD')).trim();
  await g('revert', '--no-edit', 'HEAD');
  assert.deepEqual(await w.stack(bob), {}, 'reverted');
  const his = FILES[LIST].replace('  fifth,\n', '');
  await w.write(bob, LIST, his);
  await w.commit(bob);
  assert.deepEqual(await w.own(bob), ['-  fifth,']);

  if (again === 'a newer version') await w.write(alice, LIST, HERS.replace('  first,\n', '  first,\n  newer,\n'));
  await w.adopt(bob, LIST, '--from', 'alice');
  assert.deepEqual(await w.own(bob), ['-  fifth,'], 'taken');
  await g('reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), ['-  fifth,'], 'undone');
  assert.deepEqual(await w.stack(bob), {});
  // Also once he goes on from there, and with a new daemon.
  await w.write(bob, LIST, his.replace('  first,\n', ''));
  await bob.stop();
  assert.deepEqual(await w.own(bob), ['-  first,', '-  fifth,']);

  // Her first version comes back, and this time he takes her lines out himself.
  await g('checkout', '-q', taken, '--', LIST);
  assert.deepEqual(await w.stack(bob), { alice: [LIST] }, 'back');
  await w.write(bob, LIST, FILES[LIST].replace('  second,\n', ''));
  assert.deepEqual(await w.own(bob), ['-  second,', '-  hers,', '-  alsoHers,']);
});

test('more lines of his own than of hers, written after hers were undone, then a newer version taken and undone by git reset --hard: coop diff shows only his, and the restack keeps hers (#1233)', async (t) => {
  const w = await setup(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const g = (...args) => git(bob.clone, ...args);
  const WITHOUT = FILES[LIST].replace('  fifth,\n', '');
  const his = (text) => text.replace('  first,\n', '  first,\n  his,\n  alsoHis,\n  hisToo,\n');
  const hers = WITHOUT.replace('  second,\n', '  second,\n  hers,\n');
  await w.write(alice, LIST, hers);
  await w.commit(alice);
  await w.adopt(bob, LIST, '--from', 'alice');
  await w.commit(bob);
  await g('checkout', '-q', 'origin/main', '--', LIST);
  assert.deepEqual(await w.stack(bob), {}, 'put back as main has it');
  // Both take the same line out: with her version as the base of the merge, only her own line would go.
  await w.write(bob, LIST, his(WITHOUT));
  await w.commit(bob);
  const OWN = ['+  his,', '+  alsoHis,', '+  hisToo,', '-  fifth,'];
  assert.deepEqual(await w.own(bob), OWN);

  await w.write(alice, LIST, hers.replace('  hers,\n', '  hers,\n  newer,\n'));
  await w.adopt(bob, LIST, '--from', 'alice');
  // With only a part of hers left, a stash brings it back as hers all the same.
  await w.write(bob, LIST, his(WITHOUT.replace('  second,\n', '  second,\n  newer,\n')));
  assert.deepEqual(await w.own(bob), [...OWN.slice(0, 3), '-  hers,'], 'taken');
  await g('stash', '-q');
  assert.deepEqual(await w.own(bob), OWN, 'stashed');
  await g('stash', 'pop', '-q');
  assert.deepEqual(await w.own(bob), [...OWN.slice(0, 3), '-  hers,'], 'popped');
  await g('reset', '-q', '--hard');
  assert.deepEqual(await w.own(bob), OWN, 'undone');
  // Also with a new daemon.
  await bob.stop();
  assert.deepEqual(await w.own(bob), OWN);
  assert.deepEqual(await w.stack(bob), {});

  await w.land(alice);
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(w.read(bob, LIST), his(hers), 'as git merges it');
});
