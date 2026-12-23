// Building on a teammate's work with three developers (#13): one branch on two others,
// taken to real merges into main. What must never happen is a clean merge that loses someone's lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
