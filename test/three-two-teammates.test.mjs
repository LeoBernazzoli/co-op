// Building on a teammate's work with three developers (#13): one branch on two others,
// taken to real merges into main. What must never happen is a clean merge that loses someone's lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { BOB, FILES, FLOW, LIST, NOTE, setup } from './three.mjs';

for (const order of [['bob', 'carol'], ['carol', 'bob']]) {
  test(`one branch on two teammates, landing ${order.join(' then ')}`, async (t) => {
    const w = await setup(t);
    const { alice, bob, carol } = w;
    await w.write(bob, FLOW, BOB);
    await w.write(carol, NOTE, 'export const note = 2\n// kept by carol\n');
    // Both change this one, on lines that merge.
    await w.write(bob, LIST, FILES[LIST].replace('  first,\n', '  first,\n  bobs,\n'));
    await w.write(carol, LIST, FILES[LIST].replace('  fifth,\n', '  fifth,\n  carols,\n'));
    await w.adopt(alice, '--all', '--from', 'bob');
    const second = await w.adopt(alice, '--all', '--from', 'carol');
    assert.match(second, /not taken: src\/list\.ts \(is here as bob's version, and one file is built on one teammate: once bob's branch is on main and you ran coop restack, take it again\)/);
    assert.match((await alice.coop('adopt', LIST, '--from', 'carol')).stderr, /src\/list\.ts is here as bob's version/);
    assert.deepEqual(await w.stack(alice), { bob: [FLOW, LIST], carol: [NOTE] });
    assert.deepEqual(await w.own(alice), []);
    assert.match((await carol.coop('who')).stdout, /^alice, .*, builds on bob's unmerged version of 2 files, builds on your unmerged version of 1 file/m);
    assert.match((await alice.coop('diff')).stdout, /without bob and carol's unmerged work it is built on \(3 files of theirs/);

    const mine = BOB.replace('  sortEverything(options)\n', '  sortEverything(options)\n  audit(options)\n');
    await w.write(alice, FLOW, mine);
    await w.write(alice, NOTE, 'export const note = 2\n// kept by carol\n// and alice\n');
    for (const dev of [bob, carol, alice]) await w.commit(dev);

    const devs = { bob, carol };
    await w.land(devs[order[0]]);
    // Said of everyone's work, `--landed` would take out what is not there: it needs a name.
    assert.match((await w.restack(alice, '--landed')).error, /say whose work landed in another shape: coop restack --landed bob \| carol/);
    assert.match((await w.restack(alice, '--onto', 'origin/main', '--landed')).error, /: coop restack --onto origin\/main --landed bob \| carol$/);
    const half = await w.restack(alice);
    assert.equal(half.status, 'done', half.error);
    assert.deepEqual(Object.keys(await w.stack(alice)), [order[1]]);
    assert.equal(w.read(alice), mine);
    assert.equal(w.read(alice, NOTE), 'export const note = 2\n// kept by carol\n// and alice\n');
    // What came with main is nobody's change here.
    assert.deepEqual((await w.own(alice)).filter((line) => /bobs|carols/.test(line)), []);

    await w.land(devs[order[1]]);
    const all = await w.restack(alice);
    assert.equal(all.status, 'done', all.error);
    assert.deepEqual(await w.stack(alice), {});
    await w.land(alice);
    assert.equal(await w.onMain(), mine);
    assert.equal(await w.onMain(NOTE), 'export const note = 2\n// kept by carol\n// and alice\n');
    assert.equal(await w.onMain(LIST), 'export const list = [\n  first,\n  bobs,\n  second,\n  third,\n  fourth,\n  fifth,\n  carols,\n]\n');
  });
}

test('what a teammate took from a third and left as it was is in their branch: the merge is judged with it (#364)', async (t) => {
  const [MONEY, PAY] = ['src/money.ts', 'src/pay.ts'];
  const files = { [MONEY]: 'export const total = 1\n\nexport const other = 1\n', [PAY]: "import { total } from './money'\n\nexport const pay = total\n\nconst day = 1\n" };
  const w = await setup(t, undefined, files);
  const { alice, bob, carol } = w;
  for (const file of [MONEY, PAY]) await w.write(bob, file, files[file].replaceAll('total', 'sum'));
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, MONEY, w.read(alice, MONEY).replace('other = 1', 'other = 2'));
  const told = async (session, file, content) =>
    (await carol.hook('PreToolUse', { session, tool: 'Write', file, toolInput: { content } })).json?.hookSpecificOutput.additionalContext ?? '';
  const gone = /src\/\w+\.ts uses `total`, which alice's unmerged src\/money\.ts no longer has\. git will merge the two branches without a conflict, and the result will not build/;
  const elsewhere = files[PAY].replace('day = 1', 'day = 2');

  // git takes the new name from what alice has of bob's.
  assert.doesNotMatch(await told('elsewhere', PAY, elsewhere), /will not build/);
  assert.match(await told('a new use', PAY, `${elsewhere}\nexport const twice = total\n`), gone);
  assert.match(await told('her own file', 'src/new.ts', "import { total } from './money'\n\nexport const twice = total\n"), gone);

  // What alice took is not to be had from him any more, since he undid it, or is offline: the new use is as broken as before.
  const bobs = async () => (await carol.who()).peers.find((peer) => peer.user === 'bob');
  await git(bob.clone, 'checkout', '-q', '.');
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git checkout .' } });
  await waitFor(async () => !(await bobs())?.lights.some((light) => light.kind === 'edit'), { what: 'bob to have no change' });
  assert.match(await told('undone', PAY, `${elsewhere}\nexport const twice = total\n`), gone);
  await w.write(bob, PAY, files[PAY].replaceAll('total', 'sum'));
  await bob.stop();
  await waitFor(async () => (await bobs())?.online === false, { what: 'bob to be offline' });
  assert.match(await told('offline', PAY, `${elsewhere}\nexport const twice = total\n`), gone);

  // A file of her own that alice took is as she has it herself.
  await w.write(carol, 'src/late.ts', "import { total } from './money'\n\nexport const late = total\n");
  await w.adopt(alice, 'src/late.ts', '--from', 'carol');
  assert.match(await told('taken from her', 'src/late.ts', "import { total } from './money'\n\nexport const late = total + 1\n"), /src\/late\.ts uses `total`, which alice's unmerged src\/money\.ts no longer has\. Their branch is built on yours/);
});
